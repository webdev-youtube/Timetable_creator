/* =====================================================================
   TIMETABLE APP
   Single state object drives everything. Render = rebuild DOM from state.
   ===================================================================== */

const STORAGE_KEY = 'timetable_state_v1';

// ---- Default state builder ----
function makeDefaultState() {
  const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const cols = 1 + 12; // corner + 12 hourly slots (6am - 6pm default span)
  const rows = 1 + 7;  // time row + 7 day rows

  const colTypes = ['corner', ...Array(12).fill('time')];
  const rowTypes = ['header', ...Array(7).fill('day')];

  const cells = {};
  let t = 6 * 60; // start at 6:00am in minutes
  for (let c = 0; c < cols; c++) {
    if (c === 0) continue;
    const start = t;
    const end = t + 60;
    cells[cellId(0, c)] = { text:'', start, end, color:null, bold:false, italic:false, underline:false, align:'center' };
    t = end;
  }
  cells[cellId(0,0)] = { text:'', color:null, bold:false, italic:false, underline:false, align:'center' };

  for (let r = 1; r < rows; r++) {
    cells[cellId(r,0)] = { text: days[r-1], color:null, bold:true, italic:false, underline:false, align:'center' };
    for (let c = 1; c < cols; c++) {
      cells[cellId(r,c)] = { text:'', color:null, bold:false, italic:false, underline:false, align:'left' };
    }
  }

  return {
    rows, cols,
    rowTypes, colTypes,
    cells,
    merges: [], // {id, r1,c1,r2,c2}
    colWidths: {}, // colIndex -> px override
    rowHeights: {}, // rowIndex -> px override
    darkMode: false
  };
}

function cellId(r, c) { return r + '_' + c; }
function parseCellId(id) { const [r,c] = id.split('_').map(Number); return {r,c}; }

let state = loadState() || makeDefaultState();
state.colWidths = state.colWidths || {};
state.rowHeights = state.rowHeights || {};

// ---- Selection state (not persisted) ----
let selection = new Set(); // set of "r_c" ids
let anchorCell = null;     // for shift/drag-range selection
let activeTool = 'select';
let isPointerDown = false;
let pointerMode = null;    // 'select-range' | 'move' | 'longpress-pending'
let selectDragMode = false;
let panStartScrollLeft = 0, panStartScrollTop = 0, panStartClientX = 0, panStartClientY = 0;
let resizing = null; // {type:'col'|'row', index, startClient, startSize}
let longPressTimer = null;
let longPressFired = false;
let editingCellId = null;

// ---- Persistence ----
function saveState() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (e) { console.warn('save failed', e); }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) { return null; }
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
const saveStateDebounced = debounce(saveState, 400);

/* =====================================================================
   UNDO / REDO
   Snapshot-based: before any mutating action, push a deep copy of state.
   Simple and bulletproof for a grid this size (no perf concerns).
   ===================================================================== */
const HISTORY_LIMIT = 50;
let undoStack = [];
let redoStack = [];

function snapshotForHistory() {
  return JSON.stringify(state);
}

function pushHistory() {
  undoStack.push(snapshotForHistory());
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  redoStack = []; // any new action invalidates redo
  updateUndoRedoButtons();
}

function undo() {
  if (undoStack.length === 0) return;
  redoStack.push(snapshotForHistory());
  const prev = undoStack.pop();
  state = JSON.parse(prev);
  clearSelection();
  saveState();
  render();
  updateUndoRedoButtons();
}

function redo() {
  if (redoStack.length === 0) return;
  undoStack.push(snapshotForHistory());
  const next = redoStack.pop();
  state = JSON.parse(next);
  clearSelection();
  saveState();
  render();
  updateUndoRedoButtons();
}

function updateUndoRedoButtons() {
  const undoBtn = document.getElementById('undoBtn');
  const redoBtn = document.getElementById('redoBtn');
  if (undoBtn) undoBtn.disabled = undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = redoStack.length === 0;
}

/* =====================================================================
   MERGE HELPERS
   A merge is a rectangle {r1,c1,r2,c2} (inclusive). The top-left cell
   (r1,c1) holds the visible content; other cells in the rect are hidden.
   ===================================================================== */

function findMergeContaining(r, c) {
  return state.merges.find(m => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2);
}

function isMergeOrigin(r, c) {
  const m = findMergeContaining(r, c);
  return m && m.r1 === r && m.c1 === c;
}

function rectFromSelection(cellIds) {
  let r1=Infinity, c1=Infinity, r2=-Infinity, c2=-Infinity;
  cellIds.forEach(id => {
    const {r,c} = parseCellId(id);
    r1=Math.min(r1,r); c1=Math.min(c1,c); r2=Math.max(r2,r); c2=Math.max(c2,c);
  });
  return {r1,c1,r2,c2};
}

function rectIsFull(cellIds, rect) {
  const expected = (rect.r2-rect.r1+1) * (rect.c2-rect.c1+1);
  return cellIds.size === expected;
}

function rectsOverlap(a, b) {
  return !(a.r2 < b.r1 || a.r1 > b.r2 || a.c2 < b.c1 || a.c1 > b.c2);
}

function mergeSelection() {
  if (selection.size < 2) { showToast("Select more than 1 cell to merge"); return; }
  const rect = rectFromSelection(selection);
  if (!rectIsFull(selection, rect)) { showToast("Selection must be a solid rectangle"); return; }
  const hasLocked = [...selection].some(id => state.cells[id] && state.cells[id].locked);
  if (hasLocked) { showToast("Can't merge: selection includes locked cells"); return; }

  state.merges = state.merges.filter(m => !(m.r1>=rect.r1 && m.r2<=rect.r2 && m.c1>=rect.c1 && m.c2<=rect.c2));
  const conflict = state.merges.some(m => rectsOverlap(m, rect));
  if (conflict) { showToast("Can't merge: overlaps an existing merge"); return; }

  pushHistory();
  const id = 'm' + Date.now();
  state.merges.push({ id, ...rect });

  selectCellRect(rect);
  saveStateDebounced();
  render();
  showToast("Merged");
}

function unmergeSelection() {
  const rect = rectFromSelection(selection);
  const before = state.merges.length;
  const survivors = state.merges.filter(m => !rectsOverlap(m, rect));
  if (survivors.length === before) { showToast("No merge here"); return; }
  pushHistory();
  state.merges = survivors;
  saveStateDebounced();
  render();
  showToast("Unmerged");
}

function selectCellRect(rect) {
  selection.clear();
  for (let r=rect.r1;r<=rect.r2;r++) for (let c=rect.c1;c<=rect.c2;c++) selection.add(cellId(r,c));
}

/* =====================================================================
   TIME HELPERS
   ===================================================================== */
function minutesToHHMM(min) {
  min = ((min % 1440) + 1440) % 1440;
  const h = Math.floor(min/60), m = min%60;
  return String(h).padStart(2,'0') + ':' + String(m).padStart(2,'0');
}
function hhmmToMinutes(str) {
  const [h,m] = str.split(':').map(Number);
  if (isNaN(h) || isNaN(m)) return null;
  return h*60 + m;
}

/* =====================================================================
   RENDER
   ===================================================================== */
const gridEl = document.getElementById('grid');

function buildGridTemplateColumns() {
  const parts = [];
  for (let c=0;c<state.cols;c++) {
    parts.push(state.colWidths[c] ? `${state.colWidths[c]}px` : 'minmax(var(--cell-min-w), max-content)');
  }
  return parts.join(' ');
}
function buildGridTemplateRows() {
  const parts = [];
  for (let r=0;r<state.rows;r++) {
    parts.push(state.rowHeights[r] ? `${state.rowHeights[r]}px` : 'minmax(var(--cell-min-h), max-content)');
  }
  return parts.join(' ');
}
function applyGridTemplate() {
  gridEl.style.gridTemplateColumns = buildGridTemplateColumns();
  gridEl.style.gridTemplateRows = buildGridTemplateRows();
}

function render() {
  gridEl.innerHTML = '';
  applyGridTemplate();

  const skip = new Set(); // cells hidden because they're inside a merge but not the origin

  state.merges.forEach(m => {
    for (let r=m.r1;r<=m.r2;r++) for (let c=m.c1;c<=m.c2;c++) {
      if (!(r===m.r1 && c===m.c1)) skip.add(cellId(r,c));
    }
  });

  for (let r=0; r<state.rows; r++) {
    for (let c=0; c<state.cols; c++) {
      const id = cellId(r,c);
      if (skip.has(id)) continue;

      const data = state.cells[id];
      const el = document.createElement('div');
      el.className = 'cell';
      el.dataset.id = id;
      el.dataset.r = r;
      el.dataset.c = c;

      const type = r===0 ? state.colTypes[c]==='corner'? 'corner' : 'time'
                 : c===0 ? 'day' : 'normal';
      if (type !== 'normal') el.dataset.type = type;

      const merge = findMergeContaining(r,c);
      if (merge) {
        el.style.gridRow = `${merge.r1+1} / ${merge.r2+2}`;
        el.style.gridColumn = `${merge.c1+1} / ${merge.c2+2}`;
      } else {
        el.style.gridRow = `${r+1}`;
        el.style.gridColumn = `${c+1}`;
      }

      if (data) {
        if (data.color) el.style.background = data.color;
        if (data.textColor) el.style.color = data.textColor;
        if (data.locked) el.classList.add('locked');
        if (data.bold) el.classList.add('bold');
        if (data.italic) el.classList.add('italic');
        if (data.underline) el.classList.add('underline');
        if (data.align) el.style.justifyContent = data.align==='center'?'center':data.align==='right'?'flex-end':'flex-start';
        el.style.textAlign = data.align || 'left';
      }

      if (type === 'time' && data && data.start != null) {
        el.appendChild(buildTimeRangeInput(id, data));
        // Two small grips (top + bottom edge) instead of one handle spanning
        // the full cell height -- a full-height strip used to sit right on
        // top of the start/end inputs and steal taps meant for them.
        const GRIP_H = 14;
        ['top', 'bottom'].forEach(edge => {
          const colHandle = document.createElement('div');
          colHandle.className = 'col-resize-handle';
          colHandle.dataset.col = c;
          colHandle.style.height = GRIP_H + 'px';
          colHandle.style[edge] = '0';
          el.appendChild(colHandle);
        });
      } else {
        el.textContent = data ? data.text : '';
        if (type === 'day') {
          const rowHandle = document.createElement('div');
          rowHandle.className = 'row-resize-handle';
          rowHandle.dataset.row = r;
          el.appendChild(rowHandle);
        }
      }

      if (selection.has(id)) el.classList.add('selected');

      gridEl.appendChild(el);
    }
  }
}

function buildTimeRangeInput(id, data) {
  const wrap = document.createElement('div');
  wrap.className = 'time-range';

  const startInput = document.createElement('input');
  startInput.value = minutesToHHMM(data.start);
  startInput.dataset.role = 'start';
  startInput.inputMode = 'numeric';

  const sep = document.createElement('span');
  sep.textContent = '–';

  const endInput = document.createElement('input');
  endInput.value = minutesToHHMM(data.end);
  endInput.dataset.role = 'end';
  endInput.inputMode = 'numeric';

  endInput.addEventListener('input', () => {
    const mins = hhmmToMinutes(endInput.value);
    if (mins == null) return;
    data.end = mins;
    // live-chain: update the next time cell's start in this row
    const {r,c} = parseCellId(id);
    const nextId = cellId(r, c+1);
    const nextData = state.cells[nextId];
    if (nextData && nextData.start != null) {
      nextData.start = mins;
      const nextEl = gridEl.querySelector(`[data-id="${nextId}"] input[data-role="start"]`);
      if (nextEl) nextEl.value = minutesToHHMM(mins);
    }
    saveStateDebounced();
  });
  startInput.addEventListener('input', () => {
    const mins = hhmmToMinutes(startInput.value);
    if (mins == null) return;
    data.start = mins;
    saveStateDebounced();
  });
  [startInput, endInput].forEach(inp => {
    inp.addEventListener('click', e => e.stopPropagation());
    inp.addEventListener('blur', () => render());
  });

  wrap.appendChild(startInput);
  wrap.appendChild(sep);
  wrap.appendChild(endInput);
  return wrap;
}

/* =====================================================================
   TOAST
   ===================================================================== */
let toastTimer;
function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1600);
}

/* =====================================================================
   SELECTION & POINTER INTERACTION
   - tap a cell: select it (clears prior selection)
   - tap header (row 0 or col 0... actually any cell acts as RC header
     when it's in row 0 or col 0): tap selects whole row/col
   - drag from a cell: range-select between anchor and current cell
   - long-press on a header: open RC menu (insert/remove)
   - in "type" tool: tapping a cell opens it for text editing
   ===================================================================== */

const gridScrollEl = document.getElementById('gridScroll');
const LONG_PRESS_MS = 480;

function cellElFromEvent(e) {
  const target = e.target.closest('.cell');
  return target;
}

function clearSelection() {
  selection.clear();
  anchorCell = null;
}

function setSelectionSingle(id) {
  selection.clear();
  selection.add(id);
  anchorCell = id;
}

function extendSelectionTo(id) {
  if (!anchorCell) { setSelectionSingle(id); return; }
  const a = parseCellId(anchorCell);
  const b = parseCellId(id);
  const r1 = Math.min(a.r,b.r), r2 = Math.max(a.r,b.r);
  const c1 = Math.min(a.c,b.c), c2 = Math.max(a.c,b.c);
  selection.clear();
  for (let r=r1;r<=r2;r++) for (let c=c1;c<=c2;c++) selection.add(cellId(r,c));
}

function isHeaderCell(r,c) { return r===0 || c===0; }

gridEl.addEventListener('pointerdown', onPointerDown);
window.addEventListener('pointerup', onPointerUp);
window.addEventListener('pointermove', onPointerMove);

let pointerStartId = null;
let didDragMove = false;

function onPointerDown(e) {
  const handle = e.target.closest('.col-resize-handle, .row-resize-handle');
  if (handle) {
    e.stopPropagation();
    const isCol = handle.classList.contains('col-resize-handle');
    const index = Number(isCol ? handle.dataset.col : handle.dataset.row);
    const cellRect = handle.closest('.cell').getBoundingClientRect();
    resizing = {
      type: isCol ? 'col' : 'row',
      index,
      startClient: isCol ? e.clientX : e.clientY,
      startSize: isCol ? cellRect.width : cellRect.height
    };
    return;
  }

  const cellEl = cellElFromEvent(e);
  if (!cellEl) return;
  if (e.target.tagName === 'INPUT') return; // let time inputs handle their own clicks

  const id = cellEl.dataset.id;
  const {r,c} = parseCellId(id);
  pointerStartId = id;
  didDragMove = false;
  isPointerDown = true;
  selectDragMode = false;

  panStartScrollLeft = gridScrollEl.scrollLeft;
  panStartScrollTop = gridScrollEl.scrollTop;
  panStartClientX = e.clientX;
  panStartClientY = e.clientY;

  longPressFired = false;
  clearTimeout(longPressTimer);
  longPressTimer = setTimeout(() => {
    if (!didDragMove) {
      longPressFired = true;
      if (isHeaderCell(r,c)) {
        openRcMenu(e, r, c);
      } else {
        selectDragMode = true;
        setSelectionSingle(id);
        render();
        if (navigator.vibrate) navigator.vibrate(8);
      }
    }
  }, LONG_PRESS_MS);
}

function onPointerMove(e) {
  if (resizing) {
    const delta = (resizing.type === 'col' ? e.clientX : e.clientY) - resizing.startClient;
    const newSize = Math.max(40, Math.round(resizing.startSize + delta));
    if (resizing.type === 'col') state.colWidths[resizing.index] = newSize;
    else state.rowHeights[resizing.index] = newSize;
    applyGridTemplate();
    return;
  }

  if (!isPointerDown || !pointerStartId) return;

  if (selectDragMode) {
    const cellEl = cellElFromEvent(e);
    if (!cellEl) return;
    const id = cellEl.dataset.id;
    if (!anchorCell) anchorCell = pointerStartId;
    extendSelectionTo(id);
    render();
    return;
  }

  // not in select-drag mode yet: this is a pan/scroll gesture
  const dx = e.clientX - panStartClientX;
  const dy = e.clientY - panStartClientY;
  if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
    didDragMove = true;
    clearTimeout(longPressTimer);
    gridScrollEl.scrollLeft = panStartScrollLeft - dx;
    gridScrollEl.scrollTop = panStartScrollTop - dy;
  }
}

function onPointerUp(e) {
  if (resizing) { resizing = null; saveStateDebounced(); return; }

  clearTimeout(longPressTimer);
  if (!isPointerDown) return;
  isPointerDown = false;

  if (longPressFired) {
    // either RC menu opened, or select-drag mode finished (selection already set live)
    pointerStartId = null;
    selectDragMode = false;
    return;
  }

  if (!didDragMove && pointerStartId) {
    const {r,c} = parseCellId(pointerStartId);
    if (isHeaderCell(r,c) && r===0 && c>0) {
      selectColumn(c);
      render();
    } else if (isHeaderCell(r,c) && c===0 && r>0) {
      selectRow(r);
      render();
    } else {
      setSelectionSingle(pointerStartId);
      render();
      if (activeTool === 'type') {
        openCellEditor(pointerStartId);
      }
    }
  }
  pointerStartId = null;
}

function selectRow(r) {
  selection.clear();
  for (let c=0;c<state.cols;c++) selection.add(cellId(r,c));
  anchorCell = cellId(r,0);
}
function selectColumn(c) {
  selection.clear();
  for (let r=0;r<state.rows;r++) selection.add(cellId(r,c));
  anchorCell = cellId(0,c);
}


/* =====================================================================
   CELL TEXT EDITING
   ===================================================================== */
function openCellEditor(id) {
  const el = gridEl.querySelector(`[data-id="${id}"]`);
  if (!el || el.dataset.type === 'time') return;
  const data = state.cells[id];
  if (data.locked) { showToast("Cell is locked"); return; }
  el.classList.add('editing');
  el.textContent = '';
  const input = document.createElement('textarea');
  input.className = 'cell-input';
  input.value = data.text || '';
  el.appendChild(input);
  input.focus();
  input.select();

  const originalText = data.text || '';
  const commit = () => {
    if (input.value !== originalText) {
      pushHistory();
      data.text = input.value;
      saveStateDebounced();
    }
    editingCellId = null;
    render();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = data.text || ''; input.blur(); }
  });
  input.addEventListener('click', e => e.stopPropagation());
  editingCellId = id;
}

/* =====================================================================
   RC MENU (long-press on a header -> insert/remove row or column)
   ===================================================================== */
const rcMenuEl = document.getElementById('rcMenu');
let rcMenuTarget = null; // {r, c, isRow, isCol}

function openRcMenu(e, r, c) {
  const isRow = c === 0 && r > 0;
  const isCol = r === 0 && c > 0;
  if (!isRow && !isCol) return; // long-press only meaningful on headers
  rcMenuTarget = { r, c, isRow, isCol };

  const touch = e.touches ? e.touches[0] : e;
  const x = Math.min(touch.clientX, window.innerWidth - 180);
  const y = Math.min(touch.clientY, window.innerHeight - 160);
  rcMenuEl.style.left = x + 'px';
  rcMenuEl.style.top = y + 'px';
  rcMenuEl.classList.add('open');

  if (navigator.vibrate) navigator.vibrate(12);
}

function closeRcMenu() {
  rcMenuEl.classList.remove('open');
  rcMenuTarget = null;
}

rcMenuEl.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !rcMenuTarget) return;
  const action = btn.dataset.action;
  const { r, c, isRow, isCol } = rcMenuTarget;

  pushHistory();
  if (action === 'remove') {
    if (isRow) removeRow(r);
    if (isCol) removeColumn(c);
  } else if (action === 'insert-before') {
    if (isRow) insertRow(r);
    if (isCol) insertColumn(c);
  } else if (action === 'insert-after') {
    if (isRow) insertRow(r+1);
    if (isCol) insertColumn(c+1);
  }
  closeRcMenu();
  clearSelection();
  render();
  saveStateDebounced();
});

document.addEventListener('pointerdown', (e) => {
  if (rcMenuEl.classList.contains('open') && !rcMenuEl.contains(e.target)) closeRcMenu();
});

function shiftMergesForRowInsert(at) {
  state.merges.forEach(m => {
    if (m.r1 >= at) m.r1++;
    if (m.r2 >= at) m.r2++;
  });
}
function shiftMergesForColInsert(at) {
  state.merges.forEach(m => {
    if (m.c1 >= at) m.c1++;
    if (m.c2 >= at) m.c2++;
  });
}

function insertRow(at) {
  const newCells = {};
  Object.keys(state.cells).forEach(id => {
    const {r,c} = parseCellId(id);
    const newR = r >= at ? r+1 : r;
    newCells[cellId(newR,c)] = state.cells[id];
  });
  for (let c=0;c<state.cols;c++) {
    newCells[cellId(at,c)] = { text:'', color:null, bold:false, italic:false, underline:false, align:'left' };
  }
  state.rowTypes.splice(at, 0, 'day');
  state.cells = newCells;
  state.rows++;
  shiftMergesForRowInsert(at);
}

function insertColumn(at) {
  // Figure out a sensible start/end for the new time column *before* we
  // shift anything, based on the columns that will end up on either side
  // of it -- previously this always defaulted to 00:00-01:00 no matter
  // where in the day you inserted it.
  const leftData = state.cells[cellId(0, at - 1)];
  const rightData = state.cells[cellId(0, at)];
  let newStart;
  if (leftData && leftData.end != null) newStart = leftData.end;
  else if (rightData && rightData.start != null) newStart = Math.max(0, rightData.start - 60);
  else newStart = 6 * 60;
  const newEnd = newStart + 60;

  const newCells = {};
  Object.keys(state.cells).forEach(id => {
    const {r,c} = parseCellId(id);
    const newC = c >= at ? c+1 : c;
    newCells[cellId(r,newC)] = state.cells[id];
  });
  for (let r=0;r<state.rows;r++) {
    const isTimeRow = r===0;
    newCells[cellId(r,at)] = isTimeRow
      ? { text:'', start: newStart, end: newEnd, color:null, bold:false, italic:false, underline:false, align:'center' }
      : { text:'', color:null, bold:false, italic:false, underline:false, align:'left' };
  }
  state.colTypes.splice(at, 0, 'time');
  state.cells = newCells;
  state.cols++;
  shiftMergesForColInsert(at);
}

function removeRow(r) {
  if (state.rows <= 2) { showToast("Can't remove last row"); return; }
  const newCells = {};
  Object.keys(state.cells).forEach(id => {
    const p = parseCellId(id);
    if (p.r === r) return;
    const newR = p.r > r ? p.r-1 : p.r;
    newCells[cellId(newR,p.c)] = state.cells[id];
  });
  state.rowTypes.splice(r,1);
  state.cells = newCells;
  state.rows--;
  state.merges = state.merges.filter(m => !(m.r1===r && m.r2===r))
    .map(m => ({...m, r1: m.r1>r?m.r1-1:m.r1, r2: m.r2>=r?m.r2-1:m.r2}));
}

function removeColumn(c) {
  if (state.cols <= 2) { showToast("Can't remove last column"); return; }
  const newCells = {};
  Object.keys(state.cells).forEach(id => {
    const p = parseCellId(id);
    if (p.c === c) return;
    const newC = p.c > c ? p.c-1 : p.c;
    newCells[cellId(p.r,newC)] = state.cells[id];
  });
  state.colTypes.splice(c,1);
  state.cells = newCells;
  state.cols--;
  state.merges = state.merges.filter(m => !(m.c1===c && m.c2===c))
    .map(m => ({...m, c1: m.c1>c?m.c1-1:m.c1, c2: m.c2>=c?m.c2-1:m.c2}));
}

/* =====================================================================
   TOOLBAR: tabs + tool buttons
   ===================================================================== */
const tabButtons = document.querySelectorAll('.tab-btn');
const tabMain = document.getElementById('tabMain');
const tabText = document.getElementById('tabText');

tabButtons.forEach(btn => {
  btn.addEventListener('click', () => {
    tabButtons.forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const tab = btn.dataset.tab;
    tabMain.classList.toggle('hidden', tab !== 'main');
    tabText.classList.toggle('hidden', tab !== 'text');
  });
});

document.querySelectorAll('#tabMain .tool-btn[data-tool]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool;
    if (tool === 'merge') { mergeSelection(); return; }
    if (tool === 'unmerge') { unmergeSelection(); return; }
    if (tool === 'color') { openColorPopover(btn); return; }
    if (tool === 'lock') { toggleLockSelection(); return; }
    if (tool === 'repeat') { openRepeatPopover(btn); return; }
    activeTool = tool;
    document.querySelectorAll('#tabMain .tool-btn[data-tool]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  });
});

document.getElementById('undoBtn').addEventListener('click', undo);
document.getElementById('redoBtn').addEventListener('click', redo);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
});

function toggleLockSelection() {
  if (selection.size === 0) { showToast("Select cells first"); return; }
  pushHistory();
  const anyUnlocked = [...selection].some(id => state.cells[id] && !state.cells[id].locked);
  selection.forEach(id => { if (state.cells[id]) state.cells[id].locked = anyUnlocked; });
  saveStateDebounced();
  render();
  showToast(anyUnlocked ? "Locked" : "Unlocked");
}

/* =====================================================================
   REPEAT DAY (copy a row's content/formatting to other day rows)
   ===================================================================== */
const repeatPopoverEl = document.getElementById('repeatPopover');
const dayToggleGrid = document.getElementById('dayToggleGrid');
let repeatSourceRow = null;
let repeatTargetDays = new Set();

function openRepeatPopover(anchorBtn) {
  if (selection.size === 0) { showToast("Select a row first"); return; }
  const rect = rectFromSelection(selection);
  if (rect.r1 !== rect.r2) { showToast("Select one full row to repeat"); return; }
  repeatSourceRow = rect.r1;
  repeatTargetDays = new Set();

  dayToggleGrid.innerHTML = '';
  for (let r = 1; r < state.rows; r++) {
    if (r === repeatSourceRow) continue;
    const dayData = state.cells[cellId(r,0)];
    const btn = document.createElement('div');
    btn.className = 'day-toggle';
    btn.textContent = (dayData && dayData.text) || ('Row ' + r);
    btn.dataset.row = r;
    btn.addEventListener('click', () => {
      if (repeatTargetDays.has(r)) { repeatTargetDays.delete(r); btn.classList.remove('on'); }
      else { repeatTargetDays.add(r); btn.classList.add('on'); }
    });
    dayToggleGrid.appendChild(btn);
  }

  const btnRect = anchorBtn.getBoundingClientRect();
  repeatPopoverEl.style.left = Math.min(btnRect.left, window.innerWidth-240) + 'px';
  repeatPopoverEl.style.top = Math.max(8, btnRect.top - 280) + 'px';
  repeatPopoverEl.classList.add('open');
}

document.getElementById('repeatApplyBtn').addEventListener('click', () => {
  if (repeatTargetDays.size === 0) { showToast("Pick at least one row"); return; }
  pushHistory();
  for (let c = 1; c < state.cols; c++) {
    const sourceId = cellId(repeatSourceRow, c);
    const sourceData = state.cells[sourceId];
    if (!sourceData) continue;
    repeatTargetDays.forEach(r => {
      const targetId = cellId(r, c);
      if (!state.cells[targetId] || state.cells[targetId].locked) return;
      state.cells[targetId] = { ...sourceData };
    });
  }
  saveStateDebounced();
  render();
  repeatPopoverEl.classList.remove('open');
  showToast(`Repeated to ${repeatTargetDays.size} row(s)`);
});

document.addEventListener('pointerdown', (e) => {
  if (repeatPopoverEl.classList.contains('open') &&
      !repeatPopoverEl.contains(e.target) &&
      !e.target.closest('[data-tool="repeat"]')) {
    repeatPopoverEl.classList.remove('open');
  }
});

/* =====================================================================
   TEXT FORMATTING (works on whole selection, mass-select aware)
   ===================================================================== */
document.querySelectorAll('#tabText .tool-btn[data-format]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (selection.size === 0) { showToast("Select a cell first"); return; }
    const format = btn.dataset.format;
    if (format === 'textcolor') { openColorPopover(btn, true); return; }
    const targets = [...selection].filter(id => state.cells[id] && !state.cells[id].locked);
    if (targets.length === 0) { showToast("Selected cells are locked"); return; }
    const firstId = targets[0];
    const turnOn = !state.cells[firstId][format];
    pushHistory();
    targets.forEach(id => { state.cells[id][format] = turnOn; });
    btn.classList.toggle('active', turnOn);
    saveStateDebounced();
    render();
  });
});

document.querySelectorAll('#tabText .tool-btn[data-align]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (selection.size === 0) { showToast("Select a cell first"); return; }
    const align = btn.dataset.align;
    const targets = [...selection].filter(id => state.cells[id] && !state.cells[id].locked);
    if (targets.length === 0) { showToast("Selected cells are locked"); return; }
    pushHistory();
    targets.forEach(id => { state.cells[id].align = align; });
    saveStateDebounced();
    render();
  });
});

/* =====================================================================
   COLOR POPOVER (cell color + text color, mass-select aware)
   ===================================================================== */
const colorPopoverEl = document.getElementById('colorPopover');
const colorPresetGrid = document.getElementById('colorPresetGrid');
const customColorInput = document.getElementById('customColorInput');
const PRESET_COLORS = ['#f87171','#fb923c','#fbbf24','#a3e635','#4ade80','#34d399',
                        '#22d3ee','#60a5fa','#818cf8','#c084fc','#f472b6','#94a3b8'];
let colorTargetIsText = false;

function buildColorPresets() {
  colorPresetGrid.innerHTML = '';
  const noneBtn = document.createElement('div');
  noneBtn.className = 'color-swatch none';
  noneBtn.title = 'Clear color';
  noneBtn.addEventListener('click', () => applyColor(null));
  colorPresetGrid.appendChild(noneBtn);

  PRESET_COLORS.forEach(hex => {
    const sw = document.createElement('div');
    sw.className = 'color-swatch';
    sw.style.background = hex;
    sw.addEventListener('click', () => applyColor(hex));
    colorPresetGrid.appendChild(sw);
  });
}
buildColorPresets();

function openColorPopover(anchorBtn, isText=false) {
  if (selection.size === 0) { showToast("Select a cell first"); return; }
  colorTargetIsText = isText;
  const rect = anchorBtn.getBoundingClientRect();
  colorPopoverEl.style.left = Math.min(rect.left, window.innerWidth-240) + 'px';
  colorPopoverEl.style.top = Math.max(8, rect.top - 250) + 'px';
  colorPopoverEl.classList.add('open');
}

customColorInput.addEventListener('input', () => applyColor(customColorInput.value));

function applyColor(hex) {
  const targets = [...selection].filter(id => state.cells[id] && !state.cells[id].locked);
  if (targets.length === 0) { showToast("Selected cells are locked"); return; }
  pushHistory();
  targets.forEach(id => {
    if (colorTargetIsText) state.cells[id].textColor = hex;
    else state.cells[id].color = hex;
  });
  saveStateDebounced();
  render();
}

document.getElementById('colorPopoverClose').addEventListener('click', () => {
  colorPopoverEl.classList.remove('open');
});
document.addEventListener('pointerdown', (e) => {
  if (colorPopoverEl.classList.contains('open') &&
      !colorPopoverEl.contains(e.target) &&
      !e.target.closest('[data-tool="color"]') &&
      !e.target.closest('[data-format="textcolor"]')) {
    colorPopoverEl.classList.remove('open');
  }
});

/* =====================================================================
   SETTINGS PANEL
   ===================================================================== */
const settingsBtn = document.getElementById('settingsBtn');
const settingsPanel = document.getElementById('settingsPanel');
const settingsOverlay = document.getElementById('settingsOverlay');
const closeSettingsBtn = document.getElementById('closeSettingsBtn');
const darkModeToggle = document.getElementById('darkModeToggle');

function openSettings() {
  settingsPanel.classList.add('open');
  settingsOverlay.classList.add('open');
}
function closeSettings() {
  settingsPanel.classList.remove('open');
  settingsOverlay.classList.remove('open');
}
settingsBtn.addEventListener('click', openSettings);
closeSettingsBtn.addEventListener('click', closeSettings);
settingsOverlay.addEventListener('click', closeSettings);

function applyDarkMode() {
  document.documentElement.setAttribute('data-theme', state.darkMode ? 'dark' : 'light');
  darkModeToggle.checked = state.darkMode;
}
darkModeToggle.addEventListener('change', () => {
  state.darkMode = darkModeToggle.checked;
  applyDarkMode();
  saveStateDebounced();
});

document.getElementById('resetBtn').addEventListener('click', () => {
  if (!confirm('Reset the timetable? This clears everything.')) return;
  state = makeDefaultState();
  clearSelection();
  saveState();
  render();
  closeSettings();
  showToast('Timetable reset');
});

/* =====================================================================
   EC (Export Code)
   Format TT2: gzip-compressed, key-shortened JSON, base64-encoded.
   Two things make this much smaller than the old TT1 format:
     1. Cells only store fields that differ from the default (no more
        `bold:false,italic:false,underline:false,align:"left"` repeated
        on every one of the ~80+ cells), and keys are shortened (t/s/e/
        bg/tc/b/i/u/lk/a).
     2. The resulting JSON is gzip-compressed via the browser's built-in
        CompressionStream before base64 encoding.
   TT1 (old, uncompressed full-state) codes are still accepted on import
   so old export codes people already shared keep working.
   ===================================================================== */

function pruneCellForExport(data) {
  if (!data) return undefined;
  const out = {};
  if (data.text) out.t = data.text;
  if (data.start != null) out.s = data.start;
  if (data.end != null) out.e = data.end;
  if (data.color) out.bg = data.color;
  if (data.textColor) out.tc = data.textColor;
  if (data.bold) out.b = 1;
  if (data.italic) out.i = 1;
  if (data.underline) out.u = 1;
  if (data.locked) out.lk = 1;
  if (data.align && data.align !== 'left') out.a = data.align;
  return Object.keys(out).length ? out : undefined;
}

function expandCellFromExport(o) {
  return {
    text: (o && o.t) || '',
    start: o ? o.s : undefined,
    end: o ? o.e : undefined,
    color: (o && o.bg) || null,
    textColor: (o && o.tc) || null,
    bold: !!(o && o.b),
    italic: !!(o && o.i),
    underline: !!(o && o.u),
    locked: !!(o && o.lk),
    align: (o && o.a) || 'left'
  };
}

function buildExportPayload() {
  const cl = {};
  for (const id in state.cells) {
    const pruned = pruneCellForExport(state.cells[id]);
    if (pruned) cl[id] = pruned;
  }
  return {
    r: state.rows, c: state.cols,
    rt: state.rowTypes, ct: state.colTypes,
    m: state.merges,
    cw: state.colWidths, rh: state.rowHeights,
    dm: state.darkMode ? 1 : 0,
    cl
  };
}

function restoreFromExportPayload(p) {
  const cells = {};
  for (let r = 0; r < p.r; r++) {
    for (let c = 0; c < p.c; c++) {
      const id = cellId(r, c);
      cells[id] = expandCellFromExport(p.cl ? p.cl[id] : undefined);
    }
  }
  return {
    rows: p.r, cols: p.c,
    rowTypes: p.rt, colTypes: p.ct,
    cells,
    merges: p.m || [],
    colWidths: p.cw || {},
    rowHeights: p.rh || {},
    darkMode: !!p.dm
  };
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function gzipCompress(str) {
  const bytes = new TextEncoder().encode(str);
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}
async function gzipDecompress(bytes) {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new TextDecoder().decode(buf);
}

async function encodeEC() {
  const json = JSON.stringify(buildExportPayload());
  if (typeof CompressionStream !== 'undefined') {
    try {
      const compressed = await gzipCompress(json);
      return 'TT2:' + bytesToBase64(compressed);
    } catch (e) { /* fall through to uncompressed compact format */ }
  }
  return 'TT2U:' + btoa(unescape(encodeURIComponent(json)));
}

async function decodeEC(code) {
  code = code.trim();
  if (code.startsWith('TT2:')) {
    const bytes = base64ToBytes(code.slice(4));
    const json = await gzipDecompress(bytes);
    return restoreFromExportPayload(JSON.parse(json));
  }
  if (code.startsWith('TT2U:')) {
    const json = decodeURIComponent(escape(atob(code.slice(5))));
    return restoreFromExportPayload(JSON.parse(json));
  }
  if (code.startsWith('TT1:')) {
    // Legacy full-state format, kept so old export codes still import.
    const json = decodeURIComponent(escape(atob(code.slice(4))));
    return JSON.parse(json);
  }
  throw new Error('Invalid code format');
}

/* ---- Export/Import modal ---- */
const codeModalOverlay = document.getElementById('codeModalOverlay');
const codeModal = document.getElementById('codeModal');
const codeModalTitle = document.getElementById('codeModalTitle');
const codeModalHint = document.getElementById('codeModalHint');
const codeTextarea = document.getElementById('codeTextarea');
const codeModalActionBtn = document.getElementById('codeModalActionBtn');
let codeModalMode = 'export'; // 'export' | 'import'

async function openCodeModal(mode) {
  codeModalMode = mode;
  codeModalOverlay.classList.add('open');
  codeModal.classList.add('open');
  if (mode === 'export') {
    codeModalTitle.textContent = 'Export code';
    codeModalHint.textContent = 'Copy this code to back it up or share it.';
    codeTextarea.readOnly = true;
    codeTextarea.value = 'Generating…';
    codeModalActionBtn.textContent = 'Copy code';
    codeTextarea.value = await encodeEC();
    codeTextarea.focus();
    codeTextarea.select();
  } else {
    codeModalTitle.textContent = 'Import code';
    codeModalHint.textContent = 'Paste a code below to load that timetable.';
    codeTextarea.value = '';
    codeTextarea.readOnly = false;
    codeModalActionBtn.textContent = 'Import';
    setTimeout(() => codeTextarea.focus(), 50);
  }
}

function closeCodeModal() {
  codeModalOverlay.classList.remove('open');
  codeModal.classList.remove('open');
}

document.getElementById('codeModalCloseBtn').addEventListener('click', closeCodeModal);
codeModalOverlay.addEventListener('click', closeCodeModal);

codeModalActionBtn.addEventListener('click', async () => {
  if (codeModalMode === 'export') {
    try {
      await navigator.clipboard.writeText(codeTextarea.value);
      showToast('Code copied');
    } catch (e) {
      codeTextarea.select();
      showToast('Select-all done, copy manually');
    }
  } else {
    try {
      const imported = await decodeEC(codeTextarea.value.trim());
      state = imported;
      state.colWidths = state.colWidths || {};
      state.rowHeights = state.rowHeights || {};
      clearSelection();
      saveState();
      applyDarkMode();
      render();
      closeCodeModal();
      closeSettings();
      showToast('Imported successfully');
    } catch (err) {
      showToast('Invalid code');
    }
  }
});

document.getElementById('saveCodeBtn').addEventListener('click', () => openCodeModal('export'));
document.getElementById('importBtn').addEventListener('click', () => openCodeModal('import'));

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/* =====================================================================
   EXPORT AS IMAGE (canvas snapshot of the grid)
   Renders cell-by-cell onto a canvas for crisp, high-quality output
   without external libraries.
   ===================================================================== */
// Mobile browsers (iOS Safari in particular) silently blank out or clip
// canvases whose area exceeds a device limit, which looked like "only the
// on-screen segment got exported" for large timetables. Clamp scale so the
// full grid always fits within a safe pixel budget.
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024; // ~16 megapixels, safe across mobile browsers

function renderGridToCanvas(scale=2) {
  const cellEls = [...gridEl.children];

  // Measure the grid's full, un-clipped layout box. getBoundingClientRect()
  // reflects the element's actual size regardless of scroll position, so
  // this already captures the whole timetable, not just what's visible.
  const gridRect = gridEl.getBoundingClientRect();

  const rawPixels = gridRect.width * gridRect.height * scale * scale;
  if (rawPixels > MAX_CANVAS_PIXELS) {
    scale = Math.max(1, Math.sqrt(MAX_CANVAS_PIXELS / (gridRect.width * gridRect.height)));
    showToast('Large timetable: quality reduced slightly to fit');
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(gridRect.width * scale);
  canvas.height = Math.round(gridRect.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  const isDark = state.darkMode;
  ctx.fillStyle = isDark ? '#1c1d23' : '#ffffff';
  ctx.fillRect(0,0,gridRect.width, gridRect.height);

  cellEls.forEach(el => {
    const r = el.getBoundingClientRect();
    const x = r.left - gridRect.left, y = r.top - gridRect.top;
    const w = r.width, h = r.height;
    const data = state.cells[el.dataset.id];

    ctx.fillStyle = (data && data.color) || (el.dataset.type ? (isDark?'#25262d':'#f1f2f4') : (isDark?'#1c1d23':'#ffffff'));
    ctx.fillRect(x,y,w,h);
    ctx.strokeStyle = isDark ? '#33343b' : '#e2e4e8';
    ctx.lineWidth = 1;
    ctx.strokeRect(x+0.5,y+0.5,w-1,h-1);

    const text = el.querySelector('.time-range')
      ? `${el.querySelector('[data-role="start"]').value}–${el.querySelector('[data-role="end"]').value}`
      : (data ? data.text : '');

    if (text) {
      ctx.fillStyle = (data && data.textColor) || (isDark ? '#eceef1' : '#1a1b1e');
      let weight = (data && data.bold) || el.dataset.type ? '600' : '400';
      let style = (data && data.italic) ? 'italic' : 'normal';
      ctx.font = `${style} ${weight} 13px -apple-system, sans-serif`;
      ctx.textBaseline = 'middle';
      const align = (data && data.align) || (el.dataset.type ? 'center' : 'left');
      ctx.textAlign = align === 'center' ? 'center' : align === 'right' ? 'right' : 'left';
      const tx = align === 'center' ? x + w/2 : align === 'right' ? x + w - 8 : x + 8;
      wrapText(ctx, text, tx, y + h/2, w - 16, 15, align);
    }
  });
  return canvas;
}

function wrapText(ctx, text, x, y, maxWidth, lineHeight, align) {
  const words = text.split(' ');
  let lines = [], current = '';
  words.forEach(word => {
    const test = current ? current + ' ' + word : word;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else current = test;
  });
  if (current) lines.push(current);
  const totalH = lines.length * lineHeight;
  let startY = y - totalH/2 + lineHeight/2;
  lines.forEach((line, i) => ctx.fillText(line, x, startY + i*lineHeight));
}

document.getElementById('saveImageBtn').addEventListener('click', () => {
  closeSettings();
  setTimeout(() => {
    const canvas = renderGridToCanvas(2);
    canvas.toBlob(blob => downloadBlob(blob, 'timetable.png'), 'image/png', 1.0);
  }, 200);
});

document.getElementById('saveImageHiResBtn').addEventListener('click', () => {
  closeSettings();
  setTimeout(() => {
    const canvas = renderGridToCanvas(4);
    canvas.toBlob(blob => downloadBlob(blob, 'timetable_hd.png'), 'image/png', 1.0);
  }, 200);
});

document.getElementById('savePdfBtn').addEventListener('click', () => {
  // window.open() must happen synchronously inside the click handler, or
  // mobile browsers (and some desktop ones) treat it as an unrequested
  // pop-up and silently block it -- which is what the 200ms setTimeout
  // delay below used to do. Open a blank tab immediately, fill it in once
  // the canvas is ready.
  const win = window.open('', '_blank');
  if (win) {
    win.document.write('<title>Timetable</title><body style="font-family:sans-serif;padding:40px;color:#666;">Preparing your PDF…</body>');
  }
  closeSettings();
  setTimeout(() => {
    if (!win || win.closed) {
      showToast("Couldn't open PDF — check if pop-ups are blocked");
      return;
    }
    const canvas = renderGridToCanvas(2);
    const imgData = canvas.toDataURL('image/png');
    win.document.open();
    win.document.write(`
      <html><head><title>Timetable</title>
      <style>@page{margin:0;}body{margin:0;display:flex;justify-content:center;align-items:center;}
      img{max-width:100%;height:auto;}</style></head>
      <body><img src="${imgData}" onload="window.print();"></body></html>
    `);
    win.document.close();
  }, 200);
});

document.getElementById('shareBtn').addEventListener('click', async () => {
  closeSettings();
  setTimeout(async () => {
    const canvas = renderGridToCanvas(4);
    const code = await encodeEC();
    const link = 'https://webdev-youtube.github.io/timetable_creator/';
    const message = `Hey! I made this timetable, check it out 👀\n\n${link}\n\nImport this code into the app to edit it:\n${code}`;
    canvas.toBlob(async (blob) => {
      const file = new File([blob], 'timetable.png', { type: 'image/png' });
      if (navigator.share && navigator.canShare && navigator.canShare({files:[file]})) {
        try {
          await navigator.share({ files: [file], text: message });
        } catch (e) { /* user cancelled */ }
      } else {
        downloadBlob(blob, 'timetable.png');
        try {
          await navigator.clipboard.writeText(message);
          showToast('Image downloaded, message copied to clipboard');
        } catch (e) {
          showToast('Image downloaded. Copy the code from Settings to share it');
        }
      }
    });
  }, 200);
});

/* =====================================================================
   INIT
   ===================================================================== */
applyDarkMode();
render();
updateUndoRedoButtons();

window.addEventListener('beforeunload', saveState);