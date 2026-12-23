//  NOTE: API calls must start with 'api/' in order to serve the app at any URI

'use strict';
import { h, render, useState, useEffect, useRef, html } from  './bundle.js';
import { Icons, Login, Button, Notification, Pagination } from './components.js';

const API_TIMEOUT = 30000;

function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT);

  return fetch(url, {
    ...options,
    signal: controller.signal
  }).finally(() => clearTimeout(timeoutId));
}

const Logo = props => html`<svg class=${props.class} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12.87 12.85"><defs><style>.ll-cls-1{fill:none;stroke:#000;stroke-miterlimit:10;stroke-width:0.5px;}</style></defs><g id="Layer_2" data-name="Layer 2"><g id="Layer_1-2" data-name="Layer 1"><path class="ll-cls-1" d="M12.62,1.82V8.91A1.58,1.58,0,0,1,11,10.48H4a1.44,1.44,0,0,1-1-.37A.69.69,0,0,1,2.84,10l-.1-.12a.81.81,0,0,1-.15-.48V5.57a.87.87,0,0,1,.86-.86H4.73V7.28a.86.86,0,0,0,.86.85H9.42a.85.85,0,0,0,.85-.85V3.45A.86.86,0,0,0,10.13,3,.76.76,0,0,0,10,2.84a.29.29,0,0,0-.12-.1,1.49,1.49,0,0,0-1-.37H2.39V1.82A1.57,1.57,0,0,1,4,.25H11A1.57,1.57,0,0,1,12.62,1.82Z"/><path class="ll-cls-1" d="M10.48,10.48V11A1.58,1.58,0,0,1,8.9,12.6H1.82A1.57,1.57,0,0,1,.25,11V3.94A1.57,1.57,0,0,1,1.82,2.37H8.9a1.49,1.49,0,0,1,1,.37l.12.1a.76.76,0,0,1,.11.14.86.86,0,0,1,.14.47V7.28a.85.85,0,0,1-.85.85H8.13V5.57a.86.86,0,0,0-.85-.86H3.45a.87.87,0,0,0-.86.86V9.4a.81.81,0,0,0,.15.48l.1.12a.69.69,0,0,0,.13.11,1.44,1.44,0,0,0,1,.37Z"/></g></g></svg>`;

// 服务器时钟：以 /api/time 返回的 epoch（服务端 UTC 时间戳，与时区无关）为计时基准，
// 固定按 UTC+08:00 渲染成北京时间。这样无论服务器 systemd/OS 的 TZ 是 Asia/Shanghai
// 还是 UTC、也无论浏览器本地时区是什么，顶部显示的都是北京时间，不会差 8 小时。
// 每秒自增显示、每 30 秒重新对齐（同步成功后立即刷新，避免首屏空 1 秒）。
function useServerClock() {
  const [text, setText] = useState('');
  const baseRef = useRef({ serverMs: 0, localMs: 0 });
  useEffect(() => {
    let alive = true;
    const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
    const p = n => String(n).padStart(2, '0');
    const fmt = ms => {
      const d = new Date(ms + BEIJING_OFFSET_MS);
      return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
        + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
    };
    const paint = () => {
      const { serverMs, localMs } = baseRef.current;
      if (alive && serverMs) setText(fmt(serverMs + (Date.now() - localMs)));
    };
    const sync = async () => {
      try {
        const r = await fetch('api/time', { cache: 'no-store' });
        if (!r.ok) return;
        const j = await r.json();
        const ms = Number(j.epoch) * 1000;
        if (alive && ms > 0) {
          baseRef.current = { serverMs: ms, localMs: Date.now() };
          paint();
        }
      } catch (e) { /* 忽略：网络抖动时继续用上一次基准自增 */ }
    };
    sync();
    const syncTimer = setInterval(sync, 30000);
    const tickTimer = setInterval(paint, 1000);
    return () => { alive = false; clearInterval(syncTimer); clearInterval(tickTimer); };
  }, []);
  return text;
}

function Header({logout, user, setShowSidebar, showSidebar, theme, toggleTheme}) {
  const serverTime = useServerClock();
  return html`
<div class="bg-white ind-header sticky top-0 z-[48] xw-full border-b py-2 ${showSidebar && 'pl-40'} transition-all duration-300 transform">
  <div class="px-2 w-full py-0 my-0 flex items-center">
    <button type="button" onclick=${ev => setShowSidebar(v => !v)} class="text-slate-400">
      <${Icons.bars3} class="h-6" />
    <//>
    <div class="flex flex-1 gap-x-4 self-stretch lg:gap-x-6">
      <div class="relative flex flex-1"><//>
      <div class="flex items-center gap-x-4 lg:gap-x-6">
        <span class="text-sm text-slate-400 tabular-nums" title="服务器时间">${serverTime}<//>
        <div class="hidden lg:block lg:h-4 lg:w-px lg:bg-gray-200" aria-hidden="true"><//>
        <span class="text-sm text-slate-400">logged in as: ${user}<//>
        <div class="hidden lg:block lg:h-4 lg:w-px lg:bg-gray-200" aria-hidden="true"><//>
        <${Button} title=${theme === 'ind' ? '经典风格' : '工业风格'} icon=${theme === 'ind' ? Icons.desktop : Icons.bolt} onclick=${toggleTheme} />
        <div class="hidden lg:block lg:h-4 lg:w-px lg:bg-gray-200" aria-hidden="true"><//>
        <${Button} title="Logout" icon=${Icons.logout} onclick=${logout} />
      <//>
    <//>
  <//>
<//>`;
};

function Sidebar({url, show, alarmUnread, videoEnabled}) {
  const NavLink = ({title, icon, href, url, badge}) => html`
  <div>
    <a href="#${href}" class="${href == url ? 'bg-slate-50 text-blue-600 group ind-navlink ind-navlink-active' : 'text-gray-700 hover:text-blue-600 hover:bg-gray-50 group ind-navlink'} flex gap-x-2 rounded-md px-1 py-2 text-sm leading-6 font-semibold relative whitespace-nowrap">
      <${icon} class="w-6 h-6 shrink-0"/>
      ${title}
      ${badge > 0 && html`<span class="absolute right-2 top-1/2 -translate-y-1/2 min-w-[1.35rem] px-1 py-0.5 rounded-full bg-red-500 text-white text-xs font-bold text-center leading-4">${badge > 99 ? '99+' : badge}<//>`}
    <///>
  <//>`;
  return html`
<div class="bg-violet-100 hs-overlay hs-overlay-open:translate-x-0
            -translate-x-full transition-all duration-300 transform
            fixed top-0 left-0 bottom-0 z-[60] w-40 bg-white border-r
            border-gray-200 overflow-y-auto scrollbar-y ind-sidebar
            ${show && 'translate-x-0'} right-auto bottom-0">
  <div class="flex flex-col m-4 gap-y-6">
    <div class="flex h-10 shrink-0 items-center gap-x-4 font-bold text-xl text-slate-500 ind-dim">
      <${Logo} class="h-full"/> GD
    <//>
    <div class="flex flex-1 flex-col gap-y-1">
      ${videoEnabled && html`<${NavLink} title="视频设备" icon=${Icons.camera} href="/events" url=${url} />`}
      <${NavLink} title="风机告警" icon=${Icons.exclamationTriangle} href="/wind-alarms" url=${url} badge=${url === '/wind-alarms' ? 0 : alarmUnread} />
      <${NavLink} title="光伏电流异常" icon=${Icons.bolt} href="/pv-circuit-ab" url=${url} />
      <a href="bigscreen.html" target="_blank" rel="noopener" title="在新窗口打开大屏"
         class="text-gray-700 hover:text-blue-600 hover:bg-gray-50 group ind-navlink flex gap-x-2 rounded-md px-1 py-2 text-sm leading-6 font-semibold whitespace-nowrap">
        <${Icons.desktop} class="w-6 h-6 shrink-0"/>
        大屏
      </a>
    <//>
  <//>
<//>`;
};

// NOTE: Td/Node MUST be defined at module scope, NOT inside Events.
// Defining components inside a parent gives them a new function identity on
// every parent render, which makes Preact's diffing (it matches vnodes by
// type reference) unmount+remount the whole table body — destroying the
// <tr>/<td> DOM and resetting the scroll container's scrollTop to 0.
// At module scope the type reference is stable, so Preact reconciles in place
// and preserves the DOM (and scroll position) across edits.
const Td = props => html`<td class="whitespace-nowrap border-b border-slate-200 py-2 px-4 pr-3 text-sm text-slate-900" style="width:${props.width}px">${props.text}</td>`;

const Node = ({node, isSelected, fields, formatValue, columnWidthsRef, toggleSelectNode}) => html`
<tr class="${isSelected ? 'bg-blue-50' : ''} hover:bg-gray-50 transition-colors cursor-pointer">
  <td class="whitespace-nowrap border-b border-slate-200 py-2 px-4 pr-3 text-sm text-slate-900">
    <input type="checkbox" checked=${isSelected} onclick=${() => toggleSelectNode(node.id)} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
  </td>
  ${fields.map(f => html`<${Td} text=${formatValue(node, f)} width=${columnWidthsRef.current[f.key]} />`)}
<//>`;

function Events({}) {
  const [data, setData] = useState({nodes: [], fields: [], totalItems: 0});
  const [page, setPage] = useState(() => {
    const savedPage = JSON.parse(localStorage.getItem('page'));
    return savedPage && savedPage > 0 ? savedPage : 1;
  });
  const [isOnlineFilter, setIsOnlineFilter] = useState(['0', '1']);
  const [cameraTypeFilter, setCameraTypeFilter] = useState(['1', '2', '3']);
  const [operationFilter, setOperationFilter] = useState(['', '1', '2', '3', '4']);
  const [searchKeyword, setSearchKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const keywordTimerRef = useRef(null);
  const [showOnlineDropdown, setShowOnlineDropdown] = useState(false);
  const [showCameraDropdown, setShowCameraDropdown] = useState(false);
  const [showOperationDropdown, setShowOperationDropdown] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [itemsPerPage, setItemsPerPage] = useState(50);
  const [maxPageSize, setMaxPageSize] = useState(200);
  const columnWidthsRef = useRef({});
  const [isResizing, setIsResizing] = useState(false);
  const [resizeColumn, setResizeColumn] = useState(null);
  const [startX, setStartX] = useState(0);
  const [startWidth, setStartWidth] = useState(0);
  const nodes = data.nodes;
  const fields = data.fields;
  const totalItems = data.totalItems;

  const loadData = (pg, onlineFilter, cameraFilter, opFilter, keyword) => {
    setIsLoading(true);
    setErrorMsg('');
    let url = `api/nodes/get?page=${pg}&pageSize=${itemsPerPage}&t=${Date.now()}`;
    url += `&isOnline=${onlineFilter.join(',')}`;
    url += `&cameraType=${cameraFilter.join(',')}`;
    const mappedOpFilter = opFilter ? opFilter.map(v => v === '' ? '0' : v) : [];
    url += `&operation=${encodeURIComponent(mappedOpFilter.join(','))}`;
    if (keyword) {
      url += `&keyword=${encodeURIComponent(keyword)}`;
    }
    fetchWithTimeout(url, { method: 'GET', cache: 'no-cache', credentials: 'include' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP error! status: ${r.status}`);
        return r.json();
      })
      .then(r => {
        if (r.config && r.config.defaultPageSize) {
          setItemsPerPage(r.config.defaultPageSize);
        }
        if (r.config && r.config.maxPageSize) {
          setMaxPageSize(r.config.maxPageSize);
        }
        const newFields = r.config && r.config.fields ? r.config.fields : [];
        newFields.forEach(f => {
          if (f.width && columnWidthsRef.current[f.key] === undefined) {
            columnWidthsRef.current[f.key] = f.width;
          }
        });
        const preservedFields = newFields.map(f => ({
          ...f,
          width: columnWidthsRef.current[f.key]
        }));
        const newData = {
          nodes: r.data && r.data.nodes ? r.data.nodes : [],
          fields: preservedFields,
          totalItems: r.data && r.data.total ? r.data.total : 0
        };
        setData(newData);
        setIsLoading(false);
      })
      .catch(err => {
        console.error('API Error:', err);
        if (err.name === 'AbortError') {
          setErrorMsg('请求超时，请检查网络连接');
        } else {
          setErrorMsg('数据加载失败，请稍后重试');
        }
        setData({nodes: [], fields: [], totalItems: 0});
        setIsLoading(false);
      });
  };

  const toggleOnlineFilter = (val) => {
    setIsOnlineFilter(prev => {
      return prev.includes(val) ? prev.filter(v => v !== val) : [...prev, val];
    });
    setPage(1);
    localStorage.removeItem('page');
  };

  const toggleCameraTypeFilter = (val) => {
    setCameraTypeFilter(prev => {
      return prev.includes(val) ? prev.filter(v => v !== val) : [...prev, val];
    });
    setPage(1);
    localStorage.removeItem('page');
  };

  const toggleOperationFilter = (val) => {
    setOperationFilter(prev => {
      const newFilter = prev.includes(val) ? prev.filter(v => v !== val) : [...prev, val];
      return newFilter;
    });
    setPage(1);
    localStorage.removeItem('page');
  };

  // 用 JSON.stringify 作为依赖，确保筛选内容变化（不仅仅是数量）时也重新加载
  const onlineKey = JSON.stringify(isOnlineFilter);
  const cameraKey = JSON.stringify(cameraTypeFilter);
  const operationKey = JSON.stringify(operationFilter);

  // Debounce search keyword (300ms)
  useEffect(() => {
    if (keywordTimerRef.current) {
      clearTimeout(keywordTimerRef.current);
    }
    keywordTimerRef.current = setTimeout(() => {
      setDebouncedKeyword(searchKeyword);
    }, 300);
    return () => {
      if (keywordTimerRef.current) {
        clearTimeout(keywordTimerRef.current);
      }
    };
  }, [searchKeyword]);

  // When debounced keyword changes, jump to page 1
  useEffect(() => {
    setPage(1);
    localStorage.removeItem('page');
  }, [debouncedKeyword]);

  // Use debouncedKeyword as dependency
  const keywordKey = debouncedKeyword;

  useEffect(() => {
    loadData(page, isOnlineFilter, cameraTypeFilter, operationFilter, debouncedKeyword);
  }, [page, onlineKey, cameraKey, operationKey, keywordKey]);



  useEffect(() => {
    const handleMouseMove = (e) => {
      if (!isResizing || !resizeColumn) return;
      const deltaX = e.clientX - startX;
      const newWidth = Math.max(50, startWidth + deltaX);
      columnWidthsRef.current[resizeColumn] = newWidth;
      setData(prev => prev); // 触发重新渲染以更新列宽
    };

    const handleMouseUp = () => {
      setIsResizing(false);
      setResizeColumn(null);
    };

    if (isResizing) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isResizing, resizeColumn, startX, startWidth]);

  const startResize = (e, fieldKey, currentWidth) => {
    e.preventDefault();
    setIsResizing(true);
    setResizeColumn(fieldKey);
    setStartX(e.clientX);
    setStartWidth(currentWidth);
  };

  const handlePageChange = (newPage) => {
    setPage(newPage);
    localStorage.setItem('page', newPage.toString());
    setSelectedNodes([]);
    setBatchValue('');
  };

  useEffect(() => {
    const handleClickOutside = (event) => {
      const target = event.target;
      if (!target.closest('.relative')) {
        setShowOnlineDropdown(false);
        setShowCameraDropdown(false);
        setShowOperationDropdown(false);
      }
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);

  const Th = props => {
    const colWidth = columnWidthsRef.current[props.fieldKey] !== undefined 
      ? columnWidthsRef.current[props.fieldKey] 
      : props.width || 80;
    if (props.fieldKey === 'isOnline') {
      return html`
        <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900 backdrop-blur backdrop-filter relative" style="width:${colWidth}px">
          <div class="relative">
            <button onClick=${() => { setShowOnlineDropdown(!showOnlineDropdown); setShowCameraDropdown(false); setShowOperationDropdown(false); }} class="flex items-center">
              <span>${props.title}</span>
              <svg class="ml-1 w-4 h-4 text-slate-400 transition-transform" style=${showOnlineDropdown ? 'transform: rotate(180deg)' : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            ${showOnlineDropdown && html`
              <div class="absolute top-full left-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-20 p-2 min-w-[120px]">
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${isOnlineFilter.includes('1')} onclick=${() => toggleOnlineFilter('1')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-green-600 font-medium">在线</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${isOnlineFilter.includes('0')} onclick=${() => toggleOnlineFilter('0')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-red-600 font-medium">离线</span>
                </label>
              </div>
            `}
          </div>
          <div class="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-blue-400 z-20" onmousedown=${(e) => startResize(e, props.fieldKey, colWidth)}></div>
        </th>
      `;
    }
    if (props.fieldKey === 'cameraType') {
      return html`
        <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900 backdrop-blur backdrop-filter relative" style="width:${colWidth}px">
          <div class="relative">
            <button onClick=${() => { setShowCameraDropdown(!showCameraDropdown); setShowOnlineDropdown(false); setShowOperationDropdown(false); }} class="flex items-center">
              <span>${props.title}</span>
              <svg class="ml-1 w-4 h-4 text-slate-400 transition-transform" style=${showCameraDropdown ? 'transform: rotate(180deg)' : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            ${showCameraDropdown && html`
              <div class="absolute top-full left-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-20 p-2 min-w-[140px]">
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${cameraTypeFilter.includes('1')} onclick=${() => toggleCameraTypeFilter('1')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-blue-600 font-medium">枪机</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${cameraTypeFilter.includes('2')} onclick=${() => toggleCameraTypeFilter('2')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-purple-600 font-medium">球机</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${cameraTypeFilter.includes('3')} onclick=${() => toggleCameraTypeFilter('3')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-orange-600 font-medium">半球</span>
                </label>
              </div>
            `}
          </div>
          <div class="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-blue-400 z-20" onmousedown=${(e) => startResize(e, props.fieldKey, colWidth)}></div>
        </th>
      `;
    }
    if (props.fieldKey === 'operation') {
      return html`
        <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900 backdrop-blur backdrop-filter relative" style="width:${colWidth}px">
          <div class="relative">
            <button onClick=${() => { setShowOperationDropdown(!showOperationDropdown); setShowOnlineDropdown(false); setShowCameraDropdown(false); }} class="flex items-center">
              <span>${props.title}</span>
              <svg class="ml-1 w-4 h-4 text-slate-400 transition-transform" style=${showOperationDropdown ? 'transform: rotate(180deg)' : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            ${showOperationDropdown && html`
              <div class="absolute top-full left-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-20 p-2 min-w-[160px]">
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${operationFilter.includes('')} onclick=${() => toggleOperationFilter('')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-gray-500 font-medium">未标记</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${operationFilter.includes('1')} onclick=${() => toggleOperationFilter('1')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-blue-600 font-medium">重点区域</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${operationFilter.includes('2')} onclick=${() => toggleOperationFilter('2')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-orange-600 font-medium">高风险作业</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${operationFilter.includes('3')} onclick=${() => toggleOperationFilter('3')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-yellow-600 font-medium">应急值守</span>
                </label>
                <label class="flex items-center px-2 py-1 cursor-pointer hover:bg-gray-50">
                  <input type="checkbox" checked=${operationFilter.includes('4')} onclick=${() => toggleOperationFilter('4')} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
                  <span class="ml-2 text-sm text-purple-600 font-medium">自定义</span>
                </label>
              </div>
            `}
          </div>
          <div class="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-blue-400 z-20" onmousedown=${(e) => startResize(e, props.fieldKey, colWidth)}></div>
        </th>
      `;
    }
    return html`
      <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900 backdrop-blur backdrop-filter relative" style="width:${colWidth}px">
        ${props.title}
        <div class="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-blue-400 z-20" onmousedown=${(e) => startResize(e, props.fieldKey, colWidth)}></div>
      </th>
    `;
  };

  const [editedOperations, setEditedOperations] = useState({});
  const [editedCustomOperations, setEditedCustomOperations] = useState({});
  const [hasPendingChanges, setHasPendingChanges] = useState(false);
  const [selectedNodes, setSelectedNodes] = useState([]);
  const [batchField, setBatchField] = useState('operation');
  const [batchValue, setBatchValue] = useState('');

  const handleOperationChange = (nodeId, value) => {
    setEditedOperations(prev => ({
      ...prev,
      [nodeId]: value
    }));
    // operation 为 1/2/3 时自动清空 customOperation（仅 4=自定义 才有自定义内容）
    if (value === '1' || value === '2' || value === '3') {
      setEditedCustomOperations(prev => ({
        ...prev,
        [nodeId]: ''
      }));
    }
    setHasPendingChanges(true);
  };

  const handleCustomOperationChange = (nodeId, value) => {
    setEditedCustomOperations(prev => ({
      ...prev,
      [nodeId]: value
    }));
    setHasPendingChanges(true);
  };

  const toggleSelectNode = (nodeId) => {
    setSelectedNodes(prev => {
      if (prev.includes(nodeId)) {
        return prev.filter(id => id !== nodeId);
      } else {
        return [...prev, nodeId];
      }
    });
  };

  const toggleSelectAll = () => {
    if (selectedNodes.length === nodes.length) {
      setSelectedNodes([]);
    } else {
      setSelectedNodes(nodes.map(n => n.id));
    }
  };

  const applyBatchEdit = () => {
    if (selectedNodes.length === 0 || !batchField) return;
    
    selectedNodes.forEach(nodeId => {
      if (batchField === 'operation') {
        setEditedOperations(prev => ({
          ...prev,
          [nodeId]: batchValue
        }));
        // operation 为 1/2/3 时清空 customOperation（仅 4=自定义 才有自定义内容）
        if (batchValue === '1' || batchValue === '2' || batchValue === '3') {
          setEditedCustomOperations(prev => ({
            ...prev,
            [nodeId]: ''
          }));
        }
      } else if (batchField === 'customOperation') {
        setEditedOperations(prev => ({
          ...prev,
          [nodeId]: '4'
        }));
        setEditedCustomOperations(prev => ({
          ...prev,
          [nodeId]: batchValue
        }));
      }
    });
    
    setSelectedNodes([]);
    setBatchValue('');
  };

  const saveAllOperations = () => {
    const changes = Object.keys(editedOperations);
    const customChanges = Object.keys(editedCustomOperations);
    const allChanges = [...new Set([...changes, ...customChanges])];
    if (allChanges.length === 0) return;

    // 一次性发送所有修改
    const updates = allChanges.map(nodeId => {
      const node = data.nodes.find(n => n.id === nodeId);
      const op = editedOperations[nodeId];
      const customOp = editedCustomOperations[nodeId];
      const finalOp = op !== undefined ? op : (node ? node.operation : '');
      // operation 为 1/2/3 时 customOperation 必须为空（仅 4=自定义 才有自定义内容）
      const finalCustomOp = (finalOp === '1' || finalOp === '2' || finalOp === '3')
        ? ''
        : (customOp !== undefined ? customOp : (node ? node.customOperation : ''));
      return {
        id: nodeId,
        operation: finalOp,
        customOperation: finalCustomOp
      };
    });

    fetchWithTimeout(`api/nodes/batchset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updates }),
      credentials: 'include'
    })
    .then(r => {
      if (!r.ok) throw new Error(`HTTP error! status: ${r.status}`);
      return r.json();
    })
    .then(r => {
      if (r.status === 'true') {
        setEditedOperations({});
        setEditedCustomOperations({});
        setHasPendingChanges(false);
        // 直接更新本地状态，省去 GET 请求
        setData(prev => {
          const newNodes = prev.nodes.map(node => {
            const change = updates.find(u => u.id === node.id);
            if (change) {
              return {
                ...node,
                operation: change.operation,
                customOperation: change.customOperation
              };
            }
            return node;
          });
          return { ...prev, nodes: newNodes };
        });
      }
    })
    .catch(err => console.error('Save error:', err));
  };

  const operationOptions = [
    { value: '', label: '请选择' },
    { value: '1', label: '重点区域' },
    { value: '2', label: '高风险作业' },
    { value: '3', label: '应急值守' },
    { value: '4', label: '自定义' }
  ];
  
  const operationMap = {
    '': '未标记',
    '1': '重点区域',
    '2': '高风险作业',
    '3': '应急值守',
    '4': '自定义'
  };

  const formatValue = (node, field) => {
    if (field.key === 'isOnline') {
      const isOnline = String(node[field.key]) === '1';
      return html`<span class="flex items-center"><span class="w-2 h-2 rounded-full mr-2 ${isOnline ? 'bg-green-500' : 'bg-gray-400'}"></span>${isOnline ? '在线' : '离线'}</span>`;
    }
    if (field.key === 'cameraType') {
      const types = {'1': '枪机', '2': '球机', '3': '半球', '5': '本地采集输入'};
      const getCameraColor = (val) => {
        switch(val) {
          case '枪机': return 'bg-cyan-100 text-cyan-800';
          case '球机': return 'bg-orange-100 text-orange-800';
          case '半球': return 'bg-teal-100 text-teal-800';
          case '本地采集输入': return 'bg-gray-100 text-gray-800';
          default: return 'bg-white text-gray-700';
        }
      };
      const typeName = types[node[field.key]] || node[field.key] || '-';
      return html`<span class="px-2 py-0.5 rounded text-sm ${getCameraColor(typeName)}">${typeName}</span>`;
    }
    if (field.key === 'operation') {
      const rawValue = editedOperations[node.id] || node[field.key] || '';
      const getOperationColor = (val) => {
        const displayVal = operationMap[val] || val;
        switch(displayVal) {
          case '重点区域': return 'bg-blue-100 text-blue-800 border-blue-300';
          case '高风险作业': return 'bg-red-100 text-red-800 border-red-300';
          case '应急值守': return 'bg-yellow-100 text-yellow-800 border-yellow-300';
          case '自定义': return 'bg-purple-100 text-purple-800 border-purple-300';
          default: return 'bg-white text-gray-700 border-gray-300';
        }
      };
      return html`
        <div class="flex items-center gap-2">
          <select 
            value=${rawValue} 
            onchange=${(e) => handleOperationChange(node.id, e.target.value)}
            class="px-2 py-1 border rounded text-sm ${getOperationColor(rawValue)}">
            ${operationOptions.map(opt => html`
              <option value=${opt.value}>${opt.label}</option>
            `)}
          </select>
        </div>
      `;
    }
    if (field.key === 'customOperation') {
      const isCustom = (editedOperations[node.id] || node.operation || '') === '4';
      if (isCustom) {
        return html`
          <input 
            type="text" 
            value=${editedCustomOperations[node.id] || node.customOperation || ''}
            onfocus=${() => setHasPendingChanges(true)}
            onchange=${(e) => handleCustomOperationChange(node.id, e.target.value)}
            placeholder="请输入自定义内容"
            class="px-2 py-1 border border-gray-300 rounded text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            style="width:300px" />
        `;
      }
      return '-';
    }
    return node[field.key] || '-';
  };

return html`
<div class="m-4 ind-panel divide-y divide-gray-200 rounded bg-white flex flex-col flex-1 min-h-0">
  <div class="ind-titlebar">设备通道(${totalItems})</div>
  <div class="font-semibold flex items-center text-gray-600 ind-dim px-3 justify-between whitespace-nowrap border-b border-gray-200 ind-toolbar py-2 flex-shrink-0">
    <div class="font-semibold flex items-center text-gray-600 ind-dim">
      <div class="relative mr-4 flex items-center">
        <input
          type="text"
          value=${searchKeyword}
          oninput=${(e) => setSearchKeyword(e.target.value)}
          placeholder="搜索通道名称或公司名称..."
          class="w-96 px-3 py-1.5 pl-10 ${searchKeyword ? 'pr-10' : 'pr-3'} border border-gray-300 rounded text-sm ind-input focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
        />
        <svg class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 ind-dim" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="8"/>
          <path d="M21 21l-4.35-4.35"/>
        </svg>
        ${searchKeyword && html`
          <button
            type="button"
            onclick=${() => setSearchKeyword('')}
            class="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded ind-dim"
          >
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M18 6L6 18M6 6l12 12"/>
            </svg>
          </button>
        `}
      </div>
      ${selectedNodes.length > 0 && html`
        <div class="flex items-center gap-2 mr-4">
          <span class="text-sm text-blue-600">已选择 ${selectedNodes.length} 行</span>
          <select 
            value=${batchField} 
            onchange=${(e) => { setBatchField(e.target.value); setBatchValue(''); }}
            class="px-2 py-1 border border-gray-300 rounded text-sm ind-input">
            <option value="">请选择类型</option>
            <option value="operation">操作</option>
            <option value="customOperation">自定义</option>
          </select>
          ${batchField === 'operation' && html`
            <select 
              value=${batchValue} 
              onchange=${(e) => setBatchValue(e.target.value)}
              class="px-2 py-1 border border-gray-300 rounded text-sm ind-input">
              <option value="">请选择值</option>
              <option value="1">重点区域</option>
              <option value="2">高风险作业</option>
              <option value="3">应急值守</option>
            </select>
          `}
          ${batchField === 'customOperation' && html`
            <input 
              type="text" 
              value=${batchValue} 
              oninput=${(e) => setBatchValue(e.target.value)}
              placeholder="请输入自定义内容"
              class="px-2 py-1 border border-gray-300 rounded text-sm ind-input focus:outline-none focus:ring-2 focus:ring-blue-500"
              style="width:180px" />
          `}
          <button 
            onclick=${applyBatchEdit}
            disabled=${!batchValue}
            class="px-3 py-1 bg-blue-600 text-white text-sm rounded hover:bg-blue-700 disabled:bg-gray-300 disabled:cursor-not-allowed ind-btn">批量应用</button>
        </div>
      `}
      <button 
        onclick=${saveAllOperations}
        disabled=${Object.keys(editedOperations).length === 0 && Object.keys(editedCustomOperations).length === 0 && !hasPendingChanges}
            class="px-3 py-1 bg-green-600 text-white text-sm rounded hover:bg-green-700 disabled:bg-gray-300 disabled:cursor-not-allowed">保存全部修改</button>
      ${(Object.keys(editedOperations).length > 0 || Object.keys(editedCustomOperations).length > 0) && html`
        <span class="ml-2 px-2 py-1 bg-yellow-100 text-yellow-800 text-sm rounded font-medium">
          已编辑 ${[...new Set([...Object.keys(editedOperations), ...Object.keys(editedCustomOperations)])].length} 行未保存
        </span>
      `}
    </div>
    <${Pagination} currentPage=${page} setPageFn=${handlePageChange} totalItems=${totalItems} itemsPerPage=${itemsPerPage} />
  <//>
  <div class="flex-1 min-h-0 overflow-auto scrollbar-force bg-white ind-lightbox">
    <table class="border-separate border-spacing-0 bg-white" style="table-layout: auto; width: 100%;">
      <thead>
        <tr>
          <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900 backdrop-blur backdrop-filter" style="width:40px">
            <input type="checkbox" checked=${nodes.length > 0 && selectedNodes.length === nodes.length} onclick=${toggleSelectAll} class="w-4 h-4 text-blue-600 rounded border-gray-300 focus:ring-blue-500" />
          </th>
          ${fields.map(f => html`<${Th} title=${f.label} width=${f.width} fieldKey=${f.key} />`)}
        </tr>
      </thead>
      <tbody>
        ${isLoading ? html`<tr><td colspan=${fields.length + 1} class="text-center py-8 text-blue-500">
          <div class="inline-flex items-center gap-2">
            <svg class="animate-spin h-5 w-5" viewBox="0 0 24 24" fill="none">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
            </svg>
            <span>加载中...</span>
          </div>
        </td></tr>` :
        errorMsg ? html`<tr><td colspan=${fields.length + 1} class="text-center py-8 text-red-500">${errorMsg}</td></tr>` :
        nodes.length === 0 ? html`<tr><td colspan=${fields.length + 1} class="text-center py-8 text-gray-500">暂无数据，请选择过滤条件</td></tr>` :
        nodes.map(n => h(Node, {key: n.id, node: n, isSelected: selectedNodes.includes(n.id), fields, formatValue, columnWidthsRef, toggleSelectNode}))}
      </tbody>
    </table>
  <//>
<//>`;
};

// ---- 风机告警页（数据来自 /api/alarms/ws 推送，App 持有 state） ----
// NOTE: AlarmRow 定义在模块作用域，原因见上方 Td/Node 的注释（Preact diffing）。
const ALARM_CAP = 500;  // 前端最多保留的告警条数（超出丢弃最旧）

// compact=true（event_type=false）时不渲染「事件」「规则」两列
// sel/onPick：点击行把该行的温度/极差载入上方仪表盘（再次点击取消，回到最新一条）
const AlarmRow = ({a, compact, sel, onPick}) => {
  const isAlarm = a.event === 'ALARM';
  const pi = POINT_ICON(a.point_code);
  return html`
  <tr class="hover:bg-slate-50 ind-dark-row alarm-row ${sel ? 'alarm-sel' : ''}"
      onclick=${onPick} title="点击在仪表盘中查看该行的温度 / 1h 极差 / 20s 极差">
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.ts}<//>
    ${!compact && html`
    <td class="border-b border-slate-200 py-1.5 px-4">
      <span class="px-2 py-0.5 rounded text-xs font-bold ${isAlarm ? 'bg-red-100 text-red-700 ind-badge-alarm' : 'bg-green-100 text-green-700 ind-badge-recover'}">${a.event}<//>
    <//>`}
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 overflow-hidden text-ellipsis whitespace-nowrap" title=${a.region_company_name || ''}>${a.region_company_name || ''}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 overflow-hidden text-ellipsis whitespace-nowrap" title=${a.station_name || ''}>${a.station_name || ''}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm overflow-hidden text-ellipsis whitespace-nowrap" title=${a.device_name ? `${a.device_name}(${a.device_id})` : a.device_id}>
      <span class="text-slate-800">${a.device_name || a.device_id}<//>
      ${a.device_name && html`<span class="text-slate-400 ml-1 text-xs">(${a.device_id})<//>`}
    <//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm overflow-hidden text-ellipsis whitespace-nowrap" title=${a.point_name ? `${a.point_name}(${a.point_code})` : a.point_code}>
      <span class="alarm-pt-cell">
        ${pi && h(Icons[pi.icon], {class: 'alarm-pt-ic ' + pi.cls})}
        <span class="text-slate-800">${a.point_name || a.point_code}<//>
        ${a.point_name && html`<span class="text-slate-400 ml-1 text-xs">(${a.point_code})<//>`}
      <//>
    <//>
    ${!compact && html`
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.rule_code}<//>`}
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.temperature != null ? a.temperature.toFixed(1) : '-'}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.range_1h != null ? a.range_1h.toFixed(2) : '-'}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.range_20s != null ? a.range_20s.toFixed(2) : '-'}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.alarm_type ? html`<span class="atype-badge${alarmTypeCls(a.alarm_type)}">${a.alarm_type}</span>` : ''}<//>
    <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${a.alarm_value != null ? a.alarm_value.toFixed(2) : '-'}<//>
  <//>`;
};

// 模块作用域表格头（稳定 vnode）
const alarmColumnsAll = [
  {label: '时间', width: '150px'},
  {label: '事件', width: '90px'},
  {label: '公司', width: '160px'},
  {label: '场站', width: '140px'},
  {label: '设备', width: '220px'},
  {label: '测点', width: '200px'},
  {label: '规则', width: '110px'},
  {label: '温度(°C)', width: '90px'},
  {label: '1h极差', width: '90px'},
  {label: '20s极差', width: '90px'},
  {label: '告警类型', width: '110px'},
  {label: '告警值', width: '90px'},
];
// event_type=false（alarmEventAll=false）时不取「事件」「规则」两列
const alarmColumnsCompact = alarmColumnsAll.filter(
  c => c.label !== '事件' && c.label !== '规则');

// 告警页每页条数（与 data_config.defaultPageSize 对齐）
const ALARM_PAGE_SIZE = 50;

const ALARM_EVENT_OPTIONS = ['ALARM', 'RECOVER'];
// 告警类型枚举：与 wind_alarm.py 的 ALARM_TYPE_MAP 输出严格对齐（数据库 alarm_type 列）
const ALARM_TYPE_OPTIONS = ['01-绝对值报警', '02-死值校验', '03-突变报警'];
// 全部取消勾选时发给服务端的哨兵值：任何行都不会匹配，等价于「0 条」
const ALARM_TYPE_NONE = '__none__';
// 绕组温度测点组：TEMGENSEN1/2/3 与 TEMGENSTAU/V/W 统一按「绕组温度」过滤；
// 选中时下拉值为逗号分隔的编码串，服务端按多值 point_code 展开查询。
const WINDING_POINTS = ['TEMGENSEN1', 'TEMGENSEN2', 'TEMGENSEN3',
                        'TEMGENSTAU', 'TEMGENSTAV', 'TEMGENSTAW'];
const WINDING_POINT_KEY = WINDING_POINTS.join(',');
const POINT_ICON = code =>
  WINDING_POINTS.includes(code) ? {icon: 'winding', cls: 'pt-wind'}        // 定子线圈 / TAU/V/W 绕组
  : code === 'TEMGENDRIEND'     ? {icon: 'driveEnd', cls: 'pt-drive'}     // 驱动端
  : code === 'TEMGENNONDE'      ? {icon: 'nonDriveEnd', cls: 'pt-nondrive'} // 非驱动端
  : null;
// 按告警类型前缀映射底色 class（01/02/03 → atype-01/02/03），表格列与过滤下拉共用
const alarmTypeCls = t => {
  const m = String(t || '').match(/^(\d{2})/);
  return m ? ' atype-' + m[1] : '';
};

// ---- 告警图表区（类型占比环形图 + 最新温度仪表盘，echarts 本地 UMD，免构建） ----
// 数据始终来自内存实时列表（filtered），与表格当前过滤条件联动；echarts 缺失时静默降级不渲染。
// onTypeClick(告警类型)：点击环形图扇区时回调，由父组件联动告警类型过滤。
// pick：表格中被点击选中的行；非空时仪表盘显示该行的温度/极差，空则回落到最新一条。
const AlarmCharts = ({items, pick, onTypeClick}) => {
  const ringRef = useRef(null);
  const gaugeRef = useRef(null);
  const chartsRef = useRef(null);
  const cbRef = useRef(null);
  cbRef.current = onTypeClick;  // 每次渲染同步最新回调，避免 echarts 闭包捕获旧引用
  const hasEcharts = typeof window.echarts !== 'undefined';
  // 仪表盘数据源：选中行优先，否则最新一条；右侧信息栏显示该行的场站名 · 设备名与两个极差
  const gaugeRow = pick || items.find(a => a.temperature != null) || null;
  const gaugeCap = gaugeRow
    ? [gaugeRow.station_name, gaugeRow.device_name].filter(Boolean).join(' · ')
    : '';
  const g1h = gaugeRow && gaugeRow.range_1h != null ? Number(gaugeRow.range_1h) : 0;
  const g20s = gaugeRow && gaugeRow.range_20s != null ? Number(gaugeRow.range_20s) : 0;
  const gtype = gaugeRow && gaugeRow.alarm_type ? gaugeRow.alarm_type : '';
  useEffect(() => {
    if (!hasEcharts) return undefined;
    const ring = window.echarts.init(ringRef.current);
    const gauge = window.echarts.init(gaugeRef.current);
    chartsRef.current = {ring, gauge};
    const onResize = () => { ring.resize(); gauge.resize(); };
    window.addEventListener('resize', onResize);
    // 点击扇区 → 联动过滤（p.name 即 ALARM_TYPE_OPTIONS 中的类型串）
    ring.on('click', p => {
      if (p && p.componentType === 'series' && p.name && cbRef.current) cbRef.current(p.name);
    });
    return () => {
      window.removeEventListener('resize', onResize);
      ring.dispose();
      gauge.dispose();
      chartsRef.current = null;
    };
  }, [hasEcharts]);
  useEffect(() => {
    const ch = chartsRef.current;
    if (!ch) return;
    const dark = document.documentElement.classList.contains('ind-theme');
    const txt = dark ? '#8aa2ba' : '#64748b';
    // 环形图：三类告警占比（渐变与 atype 徽标色系一致）
    const counts = {};
    for (const a of items) if (a.alarm_type) counts[a.alarm_type] = (counts[a.alarm_type] || 0) + 1;
    const GRAD = {'01': ['#ef4444', '#f87171'], '02': ['#d97706', '#fbbf24'], '03': ['#7c3aed', '#c084fc']};
    const data = ALARM_TYPE_OPTIONS.map(t => {
      const [c0, c1] = GRAD[t.slice(0, 2)] || ['#3a7bd5', '#00d2ff'];
      return {name: t, value: counts[t] || 0,
              itemStyle: {color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1,
                [{offset: 0, color: c1}, {offset: 1, color: c0}])}};
    });
    const total = data.reduce((s, d) => s + d.value, 0);
    ch.ring.setOption({
      backgroundColor: 'transparent',
      tooltip: {trigger: 'item', formatter: '{b}: {c} 条'},
      // 图例紧贴环形图右侧竖排（left 用百分比，贴着环而不是贴图表右边缘）
      legend: {orient: 'vertical', left: '44%', top: 'middle', itemGap: 6, icon: 'circle',
               itemWidth: 8, itemHeight: 8, textStyle: {color: txt, fontSize: 11}},
      series: [{
        type: 'pie', radius: ['50%', '70%'], center: ['32%', '50%'],
        label: {show: true, position: 'center', formatter: `{a|${total}}\n{b|告警}`,
                rich: {a: {color: txt, fontSize: 16, fontWeight: 700}, b: {color: txt, fontSize: 10}}},
        labelLine: {show: false},
        itemStyle: {borderColor: 'rgba(0,0,0,0.25)', borderWidth: 1, shadowBlur: 8, shadowColor: 'rgba(0,0,0,0.35)'},
        emphasis: {scale: true, scaleSize: 4},
        data,
      }],
    });
    // 仪表盘：选中行优先，否则取最新一条；外圈=温度（阈值分档与 wind_alarm.py
    // POINT_CONFIG 对齐 90/130），中圈=1h 温度极差（青色），内圈=20s 温度极差（琥珀色）；
    // 两者各用独立动态量程，避免与温度共用 0-150 刻度被压扁。
    const latest = pick || items.find(a => a.temperature != null) || null;
    const rv = latest && latest.range_1h != null ? latest.range_1h : 0;
    const rmax = Math.max(5, Math.ceil(rv / 5) * 5);
    const rv20 = latest && latest.range_20s != null ? latest.range_20s : 0;
    const rmax20 = Math.max(2, Math.ceil(rv20 / 2) * 2);
    ch.gauge.setOption({
      backgroundColor: 'transparent',
      series: [{
        type: 'gauge', startAngle: 210, endAngle: -30, min: 0, max: 150,
        radius: '100%', center: ['50%', '60%'],
        axisLine: {lineStyle: {width: 9, color: [[0.6, '#4ade80'], [0.8667, '#fbbf24'], [1, '#f87171']]}},
        axisTick: {distance: -12, length: 4, lineStyle: {color: txt, width: 1}},
        splitLine: {distance: -14, length: 9, lineStyle: {color: txt, width: 2}},
        axisLabel: {distance: -2, color: txt, fontSize: 9},
        pointer: {width: 3, length: '58%', itemStyle: {color: '#3a7bd5', shadowBlur: 6, shadowColor: 'rgba(0,0,0,0.4)'}},
        anchor: {show: true, size: 8, itemStyle: {color: '#3a7bd5'}},
        title: {show: true, offsetCenter: [0, '-42%'], color: txt, fontSize: 11},
        detail: {valueAnimation: true, fontSize: 16, fontWeight: 600, color: txt,
                 offsetCenter: [0, '28%'], formatter: v => v.toFixed(1) + ' °C'},
        data: [{value: latest ? latest.temperature : 0, name: latest ? (pick ? '选中行温度' : '最新温度') : '暂无数据'}],
      }, {
        type: 'gauge', startAngle: 210, endAngle: -30, min: 0, max: rmax,
        radius: '64%', center: ['50%', '60%'],
        axisLine: {lineStyle: {width: 4, color: [[1, dark ? '#1e3a5f' : '#cbd5e1']]}},
        axisTick: {show: false}, splitLine: {show: false}, axisLabel: {show: false},
        pointer: {width: 2, length: '68%', itemStyle: {color: '#00d2ff', shadowBlur: 4, shadowColor: 'rgba(0,0,0,0.4)'}},
        anchor: {show: false},
        title: {show: false},
        detail: {show: false},
        data: [{value: rv, name: '1h极差'}],
      }, {
        type: 'gauge', startAngle: 210, endAngle: -30, min: 0, max: rmax20,
        radius: '44%', center: ['50%', '60%'],
        axisLine: {lineStyle: {width: 3, color: [[1, dark ? '#1e3a5f' : '#e2e8f0']]}},
        axisTick: {show: false}, splitLine: {show: false}, axisLabel: {show: false},
        pointer: {width: 2, length: '72%', itemStyle: {color: '#fbbf24', shadowBlur: 4, shadowColor: 'rgba(0,0,0,0.4)'}},
        anchor: {show: false},
        title: {show: false},
        detail: {show: false},
        data: [{value: rv20, name: '20s极差'}],
      }],
      // 两个极差数值改由右侧信息栏展示（HTML），此处不再画在图表内
      graphic: [],
    });
  }, [items, pick, hasEcharts]);
  if (!hasEcharts) return null;
  return html`
  <div class="alarm-charts">
    <div class="alarm-chart-box"><div class="alarm-chart" ref=${ringRef}></div></div>
    <div class="alarm-chart-box alarm-gauge-box">
      <div class="alarm-chart" ref=${gaugeRef}></div>
      <div class="alarm-gauge-info">
        <div class="gi-dev" title=${gaugeCap}>${gaugeCap}</div>
        <div class="gi-row" title="告警类型">${gtype
          ? html`<span class="atype-badge${alarmTypeCls(gtype)}">${gtype}</span>`
          : html`<span class="gi-none">告警类型 —</span>`}</div>
        <div class="gi-row"><span class="gi-dot gi-cy"></span>1h极差 <b class="gi-cy">${g1h.toFixed(2)}</b></div>
        <div class="gi-row"><span class="gi-dot gi-am"></span>20s极差 <b class="gi-am">${g20s.toFixed(2)}</b></div>
      </div>
    </div>
  <//>`;
};

// 本地日期 YYYY-MM-DD（导出默认值；不用 toISOString 以免时区偏移）
const localDateStr = (d = new Date()) => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
// 相对当天偏移 N 天的本地日期（-1 = 昨天），用于区间导出默认值
const localDateStrOffset = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return localDateStr(d);
};

function Alarms({items, wsOk, alarmRx, authLost, onReauth, alarmEventAll}) {
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);       // 服务端告警总数（分页器用）
  const [hist, setHist] = useState([]);        // 历史页数据（page >= 2）
  const [histLoading, setHistLoading] = useState(false);
  const [histError, setHistError] = useState('');
  const [histTick, setHistTick] = useState(0);  // 过滤模式下有新告警时触发第 1 页重取
  // 过滤：测点精确匹配（下拉，选项从已见告警累积）+ 事件类型；跨页生效
  const [pointFilter, setPointFilter] = useState('');
  const [eventFilter, setEventFilter] = useState('');
  // 告警类型多选（默认全选=不过滤）；与视频设备的设备类型过滤同一交互形态
  const [alarmTypeFilter, setAlarmTypeFilter] = useState(ALARM_TYPE_OPTIONS);
  const [showTypeDropdown, setShowTypeDropdown] = useState(false);
  // 图表选中行：点击表格某行后仪表盘显示该行数据，再次点击同一行取消（回到最新一条）
  const [selId, setSelId] = useState(null);
  // 关键字搜索（场站/设备名称/设备ID），与视频设备页搜索语义一致
  const [searchKw, setSearchKw] = useState('');
  // 单日过滤（YYYY-MM-DD，本地日期）；空串 = 不过滤
  const [dateFilter, setDateFilter] = useState('');
  const typeDdRef = useRef(null);
  // 点击下拉框以外的区域自动收起
  useEffect(() => {
    if (!showTypeDropdown) return;
    const onDocDown = e => {
      if (typeDdRef.current && !typeDdRef.current.contains(e.target)) setShowTypeDropdown(false);
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [showTypeDropdown]);
  // event_type=false（alarmEventAll=false）时整个事件过滤下拉不渲染，eventFilter 恒为 ''
  const [pointOptions, setPointOptions] = useState([]);  // [{code, name}]
  // 按日期导出 CSV：默认当天（本地时区）；区间模式默认前一日 17:00:00 ~ 当日 16:59:59
  const [exportMode, setExportMode] = useState('day');  // 'day' | 'range'
  const [exportDate, setExportDate] = useState(() => localDateStr());
  const [exportStart, setExportStart] = useState(() => `${localDateStrOffset(-1)} 17:00:00`);
  const [exportEnd, setExportEnd] = useState(() => `${localDateStr()} 16:59:59`);
  // 过滤激活时的实时总数增量：仅统计匹配过滤条件的 WS 新行
  const [filteredRx, setFilteredRx] = useState(0);
  const seenMaxIdRef = useRef(0);
  const latestIdRef = useRef(0);
  latestIdRef.current = items.length ? items[0].id : 0;
  // 自动滚动：勾选=新告警实时插入并滚回顶部；取消=冻结当前视图，仅累计提示
  const [autoScroll, setAutoScroll] = useState(() => {
    try { return localStorage.getItem('alarmAutoScroll') !== '0'; } catch (e) { return true; }
  });
  const [frozenMaxId, setFrozenMaxId] = useState(null);  // 冻结时的已见最大 id
  const scrollRef = useRef(null);
  // 总数基数：每次拉取 total 时记下当时的 alarmRx，之后展示 total + 增量差值
  // （wind_alarm 为只追加表，WS 收到的增量行数即总数增量）
  const rxRef = useRef(0);
  rxRef.current = alarmRx;
  const baseRxRef = useRef(0);
  // 过滤模式第 1 页的实时重取节奏：待触发的计时器 + 上次重取时间（节流用）
  const histTickTimerRef = useRef(null);
  const lastHistFetchRef = useRef(0);

  // 告警类型过滤生效条件：全选 = 不过滤；部分勾选 = 只显示选中类型；
  // 全部取消 = 0 条（与视频设备「设备类型」清空全部一致）
  const alarmTypeKey = alarmTypeFilter.join(',');
  const alarmTypeActive = alarmTypeFilter.length < ALARM_TYPE_OPTIONS.length;
  const toggleAlarmType = t => setAlarmTypeFilter(prev =>
    prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]);
  // 关键字搜索：场站 / 设备名称 / 设备ID 任一包含即命中（与服务端 LIKE 语义一致）
  const kw = searchKw.trim();
  const filterActive = pointFilter !== '' || eventFilter !== '' || alarmTypeActive || kw !== '' || dateFilter !== '';
  const matchFilters = a =>
    (!dateFilter || (a.ts && a.ts.slice(0, 10) === dateFilter)) &&
    (!pointFilter || (pointFilter === WINDING_POINT_KEY
      ? WINDING_POINTS.includes(a.point_code)
      : a.point_code === pointFilter)) &&
    (!eventFilter || a.event === eventFilter) &&
    (!alarmTypeActive || alarmTypeFilter.includes(a.alarm_type)) &&
    (!kw || ((a.station_name && a.station_name.includes(kw)) ||
     (a.device_name && a.device_name.includes(kw)) ||
     (a.device_id && a.device_id.includes(kw))));
  // 过滤参数串：历史分页与总数查询共用（encodeURIComponent 防特殊字符）
  const filterQuery = () => {
    const q = [];
    if (pointFilter) q.push(`point_code=${encodeURIComponent(pointFilter)}`);
    if (eventFilter) q.push(`event=${encodeURIComponent(eventFilter)}`);
    // 全部取消时传一个必然不存在的类型，让服务端同样返回 0 条
    if (alarmTypeActive) {
      q.push(`alarm_type=${encodeURIComponent(alarmTypeFilter.length ? alarmTypeFilter.join(',') : ALARM_TYPE_NONE)}`);
    }
    if (kw) q.push(`keyword=${encodeURIComponent(kw)}`);
    if (dateFilter) q.push(`date=${encodeURIComponent(dateFilter)}`);
    return q.length ? '&' + q.join('&') : '';
  };

  // 区间输入为 24 小时制文本 YYYY-MM-DD HH:MM[:SS]（避免 datetime-local 在
  // en-US 环境下渲染成 AM/PM）；转成接口要求的 YYYY-MM-DD HH:MM:SS
  const toApiTs = v => {
    const s = (v || '').trim().replace('T', ' ');
    const m = s.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return '';
    const hh = +m[2], mi = +m[3], ss = m[4] ? +m[4] : 0;
    if (hh > 23 || mi > 59 || ss > 59) return '';
    return `${m[1]} ${m[2]}:${m[3]}:${String(ss).padStart(2, '0')}`;
  };

  // 按日期/区间导出 CSV：走 GET 附件下载，cookie 自动携带，无需前端拼接内容
  const exportCsv = () => {
    let q = '';
    const fixed = '发动机驱动端-非驱动端-绕组报警.xlsx';
    let name = '';
    if (exportMode === 'day') {
      if (!exportDate) return;
      q = `date=${encodeURIComponent(exportDate)}`;
      name = `${exportDate}_${fixed}`;
    } else {
      const st = toApiTs(exportStart);
      const en = toApiTs(exportEnd);
      if (!st || !en) {
        alert('时间格式应为 YYYY-MM-DD HH:MM:SS（24 小时制，小时 00-23）');
        return;
      }
      q = `start=${encodeURIComponent(st)}&end=${encodeURIComponent(en)}`;
      name = `${st.replace(/[ :]/g, '-')}_${en.replace(/[ :]/g, '-')}_${fixed}`;
    }
    const a = document.createElement('a');
    a.href = `api/alarms/export?${q}`;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // 切到区间模式时重置为前一日 17:00:00 ~ 当日 16:59:59（风机日报周期）
  const toggleExportMode = () => {
    if (exportMode === 'day') {
      setExportStart(`${localDateStrOffset(-1)} 17:00:00`);
      setExportEnd(`${localDateStr()} 16:59:59`);
      setExportMode('range');
    } else {
      setExportMode('day');
    }
  };

  // 测点下拉选项：从 WS 实时列表与历史页响应中累积去重（按编码排序）。
  // 仅"出现过告警的测点"才有意义——未告警的测点过滤结果必然为空。
  // 绕组温度组（TEMGENSEN1/2/3、TEMGENSTAU/V/W）折叠为单个「绕组温度」选项。
  useEffect(() => {
    setPointOptions(prev => {
      const map = new Map(prev.map(o => [o.code, o.name]));
      let changed = false;
      for (const src of [items, hist]) {
        for (const a of src) {
          if (!a.point_code) continue;
          const isWinding = WINDING_POINTS.includes(a.point_code);
          const key = isWinding ? WINDING_POINT_KEY : a.point_code;
          const name = isWinding ? '绕组温度' : (a.point_name || '');
          if (!map.has(key)) {
            map.set(key, name);
            changed = true;
          }
        }
      }
      if (!changed) return prev;
      return [...map.entries()].map(([code, name]) => ({code, name}))
        .sort((x, y) => x.code.localeCompare(y.code));
    });
  }, [items, hist]);

  // 过滤条件变化：回到第 1 页，重置过滤增量的统计起点
  useEffect(() => {
    setPage(1);
    seenMaxIdRef.current = latestIdRef.current;
    setFilteredRx(0);
    setSelId(null);          // 过滤条件变化：清空图表选中行
  }, [pointFilter, eventFilter, alarmTypeKey, searchKw, dateFilter]);
  // 翻页后选中行不再属于当前视图，清空选择（仪表盘回到最新一条）
  useEffect(() => { setSelId(null); }, [page]);

  // 过滤激活时，累加 WS 新行中匹配过滤的行数（items 按 id 倒序，新行在头部）
  useEffect(() => {
    if (!filterActive) return;
    const maxId = latestIdRef.current;
    if (maxId < seenMaxIdRef.current) {
      seenMaxIdRef.current = maxId;  // snapshot 重置等情况：跟随最新基线
      return;
    }
    if (maxId === seenMaxIdRef.current) return;
    let add = 0;
    for (const a of items) {
      if (a.id <= seenMaxIdRef.current) break;
      if (matchFilters(a)) add++;
    }
    seenMaxIdRef.current = maxId;
    if (add > 0) setFilteredRx(c => c + add);
  }, [items, pointFilter, eventFilter, alarmTypeKey, searchKw, dateFilter]);

  // 过滤状态下第 1 页保持实时：有新匹配行时重取第 1 页。
  // 这里必须用「节流」而不是防抖：持续插入告警时防抖计时器会被不断重置，
  // 导致过滤视图永远等不到刷新（表现为一直是历史快照）。节流保证最迟 1s 刷新一次。
  useEffect(() => {
    if (!filterActive || page !== 1 || filteredRx <= 0) return;
    if (histTickTimerRef.current !== null) return;  // 已排队：合并期间到达的新行
    const wait = Math.max(0, 1000 - (Date.now() - lastHistFetchRef.current));
    histTickTimerRef.current = setTimeout(() => {
      histTickTimerRef.current = null;
      lastHistFetchRef.current = Date.now();
      setHistTick(x => x + 1);
    }, wait);
  }, [filteredRx, filterActive, page, pointFilter, eventFilter, alarmTypeKey, searchKw, dateFilter]);
  // 组件卸载时清理尚未触发的重取计时器
  useEffect(() => () => {
    if (histTickTimerRef.current !== null) {
      clearTimeout(histTickTimerRef.current);
      histTickTimerRef.current = null;
    }
  }, []);

  // 总数：进入页面 / WS 重连成功 / 过滤条件变化时向服务端取一次；失败时用已加载条数兜底
  useEffect(() => {
    fetchWithTimeout(`api/alarms/get?page=1&pageSize=1${filterQuery()}&t=${Date.now()}`, { method: 'GET', cache: 'no-cache', credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then(r => { if (r && typeof r.total === 'number') { baseRxRef.current = rxRef.current; setTotal(r.total); } })
      .catch(() => {});
  }, [wsOk, pointFilter, eventFilter, alarmTypeKey, searchKw, dateFilter]);

  // 第 1 页且无过滤时用 WS 内存列表（实时）；有过滤或第 2 页起向服务端按 id 倒序取历史
  useEffect(() => {
    if (page === 1 && !filterActive) {
      setHist([]);
      setHistError('');
      return undefined;
    }
    let cancelled = false;
    setHistLoading(true);
    setHistError('');
    fetchWithTimeout(`api/alarms/get?page=${page}&pageSize=${ALARM_PAGE_SIZE}${filterQuery()}&t=${Date.now()}`, { method: 'GET', cache: 'no-cache', credentials: 'include' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(r => {
        if (cancelled) return;
        setHist(r.items || []);
        if (typeof r.total === 'number') { baseRxRef.current = rxRef.current; setTotal(r.total); }
        // 后台重取已包含最新行，清掉增量计数，避免总数重复累加
        setFilteredRx(0);
        setHistLoading(false);
      })
      .catch(err => {
        if (cancelled) return;
        // 后台刷新失败时保留已有行，只有首次加载失败才落到空态提示
        setHistError(err && err.message === 'HTTP 403'
          ? '未登录或登录已过期，请重新登录'
          : '历史数据加载失败，请稍后重试');
        setHistLoading(false);
      });
    return () => { cancelled = true; };
  }, [page, filterActive, pointFilter, eventFilter, alarmTypeKey, searchKw, dateFilter, histTick]);

  // 自动滚动：第 1 页有新数据（实时前插 / 过滤后台重取）时把滚动条拉回顶部
  useEffect(() => {
    if (page !== 1 || !autoScroll) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
  }, [items, hist, page, autoScroll]);

  const toggleAutoScroll = checked => {
    setAutoScroll(checked);
    try { localStorage.setItem('alarmAutoScroll', checked ? '1' : '0'); } catch (e) {}
    if (checked) {
      setFrozenMaxId(null);          // 恢复实时跟随
      const el = scrollRef.current;
      if (el) el.scrollTop = 0;
    } else {
      setFrozenMaxId(items.length ? items[0].id : 0);  // 冻结在当前已见范围
    }
  };

  // 冻结边界：取消自动滚动后，id 大于边界的告警先不插入表格，只累计计数；
  // 过滤视图始终跟随最新（由后台重取实现），不做冻结
  const frozenBound = (autoScroll || filterActive)
    ? null
    : (frozenMaxId === null ? (items.length ? items[0].id : 0) : frozenMaxId);
  const visibleAll = frozenBound === null ? items : items.filter(x => x.id <= frozenBound);
  // 冻结横幅计数：边界外且匹配过滤条件的新行（无过滤时 matchFilters 恒真）
  const pendingNew = frozenBound === null ? 0
    : items.filter(x => x.id > frozenBound && matchFilters(x)).length;

  const revealNew = () => {
    if (items.length) setFrozenMaxId(items[0].id);
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
  };

  // 实时页（第 1 页且无过滤）走内存过滤；有过滤或历史页已由服务端按相同条件过滤
  const filtered = filterActive ? visibleAll.filter(matchFilters) : visibleAll;
  const rows = (page === 1 && !filterActive) ? filtered.slice(0, ALARM_PAGE_SIZE) : hist;
  // 图表选中行：只按当前表格行查找；翻页/过滤/新数据把它挤出列表时自动回落到最新一条
  const selRow = selId == null ? null : (rows.find(r => r.id === selId) || null);
  // event_type=false（alarmEventAll=false）时不取「事件」「规则」两列
  const compact = !alarmEventAll;
  const columns = compact ? alarmColumnsCompact : alarmColumnsAll;
  // 实时总数：基数 + 取数后实收的 WS 增量（过滤激活时仅统计匹配行）；
  // 条数下限由内存列表兜底
  const liveTotal = filterActive
    ? total + filteredRx
    : total + Math.max(0, alarmRx - baseRxRef.current);
  const shownTotal = (page === 1 && !filterActive) ? Math.max(liveTotal, filtered.length) : Math.max(liveTotal, hist.length);
  const realtimeMode = page === 1 && !filterActive;   // 无过滤的第 1 页为纯内存实时视图
  const showBanner = page === 1 && pendingNew > 0;
  return html`
  <div class="flex-1 min-h-0 flex flex-col p-2">
    <div class="ind-panel flex-1 min-h-0 flex flex-col">
    <div class="ind-titlebar">
      <span class="text-lg font-bold text-slate-700 ind-text">风机告警</span>
      <span class="flex items-center gap-1.5 text-sm ${wsOk ? 'text-green-600 ind-ok' : (authLost ? 'text-amber-600' : 'text-red-500 ind-bad')}">
        <span class="lamp ${wsOk ? 'lamp-green' : 'lamp-red'}"><//>
        ${wsOk ? '已连接' : (authLost ? '登录已失效' : '重连中...')}
      <//>
      ${!wsOk && authLost && html`<button type="button" class="alarm-reauth text-sm px-2 py-0.5 rounded border border-amber-400 text-amber-600 hover:bg-amber-50" onclick=${onReauth}>重新登录<//>`}
      <span class="text-sm ind-dim">共 ${shownTotal} 条</span>
      ${page > 1 && html`<span class="alarm-hist-hint" title="翻页后为历史快照，返回第 1 页恢复实时">历史浏览中<//>`}
      <label class="alarm-auto-scroll ${!realtimeMode ? 'opacity-40' : ''}" title=${!realtimeMode ? (page === 1 ? '过滤视图自动跟随最新数据' : '仅第 1 页可用') : '勾选：新告警自动滚到顶部；取消：冻结当前列表，只提示新告警数量'}>
        <svg class="turbine-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
          <path d="M12 12.6 L12 21" />
          <path d="M9 21 L15 21" />
          <g class="turbine-blades" fill="currentColor" stroke="none">
            <path d="M12 10.8 L11 2.8 L13 2.8 Z" />
            <path d="M12 10.8 L11 2.8 L13 2.8 Z" transform="rotate(120 12 11)" />
            <path d="M12 10.8 L11 2.8 L13 2.8 Z" transform="rotate(240 12 11)" />
            <circle cx="12" cy="11" r="1.4" />
          </g>
        </svg>
        <input type="checkbox" checked=${realtimeMode ? autoScroll : true} disabled=${!realtimeMode} onchange=${e => toggleAutoScroll(e.target.checked)} />
        自动滚动
      <//>
    <//>
    <${AlarmCharts} items=${filtered} pick=${selRow} onTypeClick=${t => setAlarmTypeFilter(prev =>
      (prev.length === 1 && prev[0] === t) ? ALARM_TYPE_OPTIONS : [t])} />
    <div class="alarm-filterbar">
      <span class="alarm-filter-label">测点</span>
      <select class="alarm-filter-select" value=${pointFilter}
              onchange=${e => setPointFilter(e.target.value)}
              title="按测点编码精确过滤（选项来自已出现的告警）">
        <option value="">全部测点</option>
        ${pointOptions.map(o => html`<option key=${o.code} value=${o.code}>${o.code === WINDING_POINT_KEY ? o.name : o.code + (o.name ? ' · ' + o.name : '')}</option>`)}
      </select>
      <span class="alarm-filter-label">告警类型</span>
      <div class="alarm-type-dd" ref=${typeDdRef}>
        <button type="button" class="alarm-filter-select alarm-type-btn"
                onclick=${() => setShowTypeDropdown(v => !v)}
                title="按告警类型过滤（01-绝对值报警 / 02-死值校验 / 03-突变报警）">
          <span>${alarmTypeFilter.length === 0 ? '未选类型（0 条）' : (alarmTypeActive ? `已选 ${alarmTypeFilter.length} 类` : '全部类型')}</span>
          <svg class="alarm-type-caret" style=${showTypeDropdown ? 'transform: rotate(180deg)' : ''}
               viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        ${showTypeDropdown && html`
          <div class="alarm-type-panel">
            <label class="alarm-type-item">
              <input type="checkbox" checked=${!alarmTypeActive}
                     onclick=${() => setAlarmTypeFilter(alarmTypeFilter.length === ALARM_TYPE_OPTIONS.length ? [] : ALARM_TYPE_OPTIONS)} />
              <span class="alarm-type-text alarm-type-all">全部</span>
            </label>
            ${ALARM_TYPE_OPTIONS.map(t => html`
              <label class="alarm-type-item" key=${t}>
                <input type="checkbox" checked=${alarmTypeFilter.includes(t)} onclick=${() => toggleAlarmType(t)} />
              <span class="alarm-type-text atype-badge${alarmTypeCls(t)}">${t}</span>
              </label>`)}
          </div>`}
      </div>
      <span class="alarm-filter-label">搜索</span>
      <input class="alarm-filter-select alarm-search-input" type="text"
             placeholder="场站 / 设备" title="按场站、设备名称或设备ID模糊搜索"
             value=${searchKw} oninput=${e => setSearchKw(e.target.value)} />
      <span class="alarm-filter-label">日期</span>
      <input type="date" class="alarm-export-date" value=${dateFilter}
             onchange=${e => setDateFilter(e.target.value)}
             title="只看所选日期（本地日期）的告警；留空显示全部" />
      ${alarmEventAll && html`
      <span class="alarm-filter-label">事件</span>
      <select class="alarm-filter-select" value=${eventFilter}
              onchange=${e => setEventFilter(e.target.value)}
              title="按事件类型过滤（ALARM=触发 / RECOVER=恢复）">
        <option value="">全部事件</option>
        ${ALARM_EVENT_OPTIONS.map(ev => html`<option key=${ev} value=${ev}>${ev}</option>`)}
      </select>`}
      ${filterActive && html`<button type="button" class="alarm-filter-clear"
        onclick=${() => { setPointFilter(''); setEventFilter(''); setAlarmTypeFilter(ALARM_TYPE_OPTIONS); setSearchKw(''); setDateFilter(''); }}>清除筛选<//>`}
      ${filterActive && html`<span class="alarm-filter-hint">当前为过滤模式，分页数据全部由服务端按条件查询<//>`}
      <span class="alarm-export-group">
        ${exportMode === 'day' ? html`
          <span class="alarm-filter-label">按日期导出</span>
          <input type="date" class="alarm-export-date" value=${exportDate}
                 onchange=${e => setExportDate(e.target.value)}
                 title="选择导出哪一天的告警（本地日期）" />
        ` : html`
          <span class="alarm-filter-label">区间导出</span>
          <input type="text" class="alarm-export-date" style="width:148px"
                 value=${exportStart} placeholder="YYYY-MM-DD HH:MM:SS"
                 oninput=${e => setExportStart(e.currentTarget.value)}
                 title="开始时刻（24 小时制，小时 00-23）" />
          <span class="alarm-export-tilde">~</span>
          <input type="text" class="alarm-export-date" style="width:148px"
                 value=${exportEnd} placeholder="YYYY-MM-DD HH:MM:SS"
                 oninput=${e => setExportEnd(e.currentTarget.value)}
                 title="结束时刻（24 小时制，小时 00-23）" />
        `}
        <button type="button" class="alarm-filter-clear" onclick=${exportCsv}
                title="导出所选范围为 CSV（UTF-8 BOM，Excel 可直接打开）">导出 CSV<//>
        <button type="button" class="alarm-export-mode"
                onclick=${toggleExportMode}
                title="切换 单日 / 自定义区间">${exportMode === 'day' ? '切到区间' : '切到单日'}<//>
      <//>
    <//>
    ${showBanner && html`<div class="alarm-new-banner" onclick=${revealNew}>↑ ${pendingNew} 条新告警，点击查看<//>`}
    <div class="flex-1 min-h-0 overflow-auto scrollbar-force bg-white ind-lightbox ind-darktable" ref=${scrollRef}>
      <table class="border-separate border-spacing-0 bg-white ind-darktable" style="table-layout: fixed; width: 100%;">
        <thead>
          <tr>
            ${columns.map(c => html`
              <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900" style=${c.width ? `width:${c.width}` : ''}>${c.label}<//>
            `)}
          <//>
        <//>
        <tbody>
          ${rows.length === 0 ? html`<tr><td colspan=${columns.length} class="text-center py-8 text-gray-500">
            ${page !== 1
              ? (histLoading ? '加载中...' : (histError || '本页暂无数据'))
              : (filterActive
                ? (histLoading ? '加载中...' : (histError || '暂无匹配的告警记录'))
                : (wsOk ? '暂无告警，等待新事件...' : '未连接告警服务，等待重连...'))}
          <//></tr>` :
          rows.map(a => h(AlarmRow, {key: a.id, a, compact,
            sel: a.id === selId,
            onPick: () => setSelId(prev => (prev === a.id ? null : a.id))}))}
        <//>
      <//>
    <//>
    ${shownTotal > 0 && html`<${Pagination} currentPage=${page} setPageFn=${setPage} totalItems=${shownTotal} itemsPerPage=${ALARM_PAGE_SIZE} />`}
    <//>
  <//>`;
};

// ---- 光伏电流异常分页查询页（数据来自 /api/pv-circuit-ab/get，纯定时写入，无 WS） ----
const PV_AB_PAGE_SIZE = 50;
function PvCircuitAb({}) {
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [keyword, setKeyword] = useState('');
  const [dateFilter, setDateFilter] = useState(() => localDateStr());
  // 首次进入先探测"最新有数据的日期"再查询：默认取今天时，如果当天还没跑
  // pv_to_excel.py，页面会显示"共 0 条/无数据"，容易被误认为接口没数据。
  const [dateReady, setDateReady] = useState(false);
  // 探测得到的最新数据日期，作为"默认值"：它本身不算用户筛选，
  // 否则「清除筛选」会在刚进入页面时就出现。
  const [defaultDate, setDefaultDate] = useState('');
  const [regionFilter, setRegionFilter] = useState('');
  const [stationFilter, setStationFilter] = useState('');
  const [deviceFilter, setDeviceFilter] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const querySeqRef = useRef(0);    // 查询序号：丢弃过期响应（见下方主查询 effect）

  const kw = keyword.trim();
  const dateF = dateFilter.trim();
  const regionF = regionFilter.trim();
  const stationF = stationFilter.trim();
  const deviceF = deviceFilter.trim();

  useEffect(() => {
    let alive = true;
    fetchWithTimeout(`api/pv-circuit-ab/get?page=1&pageSize=1&t=${Date.now()}`,
      { method: 'GET', cache: 'no-cache', credentials: 'include' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (!alive) return;
        const items = (d && d.items) || [];
        // 服务端按 abnormal_date DESC 排序，首行即最新有数据的日期
        const latest = items.length ? String(items[0].abnormal_date || '') : '';
        if (latest && latest !== dateFilter) {
          setDateFilter(latest);
          setDefaultDate(latest);
        }
        setDateReady(true);
      })
      .catch(() => { if (alive) setDateReady(true); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!dateReady) return;           // 等默认日期确定后再查，避免闪一次空结果
    // 请求序号守卫：快速切日期/连点刷新时多个请求同时在途，先发出的旧响应
    // 可能后到；若不丢弃就会覆盖新结果（表格闪回旧数据甚至 0 条）。
    // 只有持有最新序号的响应才允许写 state。
    const seq = ++querySeqRef.current;
    const q = [`page=${page}`, `pageSize=${PV_AB_PAGE_SIZE}`];
    if (dateF)      q.push(`date=${encodeURIComponent(dateF)}`);
    if (regionF)    q.push(`region=${encodeURIComponent(regionF)}`);
    if (stationF)   q.push(`stationName=${encodeURIComponent(stationF)}`);
    if (deviceF)    q.push(`deviceId=${encodeURIComponent(deviceF)}`);
    if (kw)         q.push(`keyword=${encodeURIComponent(kw)}`);
    setLoading(true);
    setError('');
    fetchWithTimeout(`api/pv-circuit-ab/get?${q.join('&')}&t=${Date.now()}`,
      { method: 'GET', cache: 'no-cache', credentials: 'include' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => {
        if (seq !== querySeqRef.current) return;   // 过期响应：丢弃
        setRows(data.items || []);
        setTotal(Number(data.total) || 0);
      })
      .catch(e => {
        if (seq !== querySeqRef.current) return;   // 过期请求的失败同样丢弃
        setError(e.message || '请求失败');
        setRows([]);
        setTotal(0);
      })
      .finally(() => {
        if (seq === querySeqRef.current) setLoading(false);
      });
  }, [page, dateF, regionF, stationF, deviceF, kw, refreshTick, dateReady]);

  const dateOnChange = v => { setDateFilter(v); setPage(1); };
  const doRefresh = () => { setPage(1); setRefreshTick(t => t + 1); };
  const clearFilters = () => {
    setKeyword(''); setDateFilter(defaultDate || localDateStr());
    setRegionFilter(''); setStationFilter(''); setDeviceFilter('');
    setPage(1); setRefreshTick(t => t + 1);
  };

  // 默认日期是自动填的，不算用户筛选（否则首屏就显示「清除筛选」）
  const hasFilter = (dateF !== '' && dateF !== defaultDate) ||
    kw !== '' || regionF !== '' || stationF !== '' || deviceF !== '';

  return html`
  <div class="flex-1 min-h-0 flex flex-col p-2">
    <div class="ind-panel flex-1 min-h-0 flex flex-col">
    <div class="ind-titlebar">
      <span class="text-lg font-bold text-slate-700 ind-text">光伏电流异常</span>
      <span class="text-sm ind-dim">共 ${total} 条</span>
      ${loading && html`<span class="text-sm text-slate-400">加载中...</span>`}
    <//>
    <div class="alarm-filterbar">
      <span class="alarm-filter-label">日期</span>
      <input type="date" class="alarm-filter-select"
             value=${dateF} onchange=${ev => dateOnChange(ev.target.value)} />
      <span class="alarm-filter-label">公司</span>
      <input class="alarm-filter-select" type="text"
             placeholder="精确匹配"
             value=${regionF}
             oninput=${ev => setRegionFilter(ev.target.value)}
             onkeydown=${ev => { if (ev.key === 'Enter') { setPage(1); setRefreshTick(t => t + 1); } }} />
      <span class="alarm-filter-label">场站</span>
      <input class="alarm-filter-select" type="text"
             placeholder="精确匹配"
             value=${stationF}
             oninput=${ev => setStationFilter(ev.target.value)}
             onkeydown=${ev => { if (ev.key === 'Enter') { setPage(1); setRefreshTick(t => t + 1); } }} />
      <span class="alarm-filter-label">逆变器ID</span>
      <input class="alarm-filter-select" type="text"
             placeholder="精确匹配"
             value=${deviceF}
             oninput=${ev => setDeviceFilter(ev.target.value)}
             onkeydown=${ev => { if (ev.key === 'Enter') { setPage(1); setRefreshTick(t => t + 1); } }} />
      <span class="alarm-filter-label">关键字</span>
      <input class="alarm-filter-select alarm-search-input" type="text"
             placeholder="场站/逆变器名/ID 模糊"
             value=${kw}
             oninput=${ev => setKeyword(ev.target.value)}
             onkeydown=${ev => { if (ev.key === 'Enter') { setPage(1); setRefreshTick(t => t + 1); } }} />
      ${hasFilter && html`<button type="button" class="alarm-filter-clear" onclick=${clearFilters}>清除筛选<//>`}
      <button type="button" class="alarm-filter-clear" onclick=${doRefresh} title="重新查询"
              style="display:inline-flex;align-items:center;gap:4px;white-space:nowrap;">
        <${Icons.refresh} class="w-4 h-4"/>刷新
      <//>
    <//>
    ${error ? html`<div class="alarm-new-banner" style="cursor:default;background:#fef2f2;color:#b91c1c;">${error}<//>` :
      rows.length === 0 && !loading
        ? html`<div class="flex-1 flex items-center justify-center text-gray-500 text-sm">无数据</div>`
        : html`
    <div class="flex-1 min-h-0 overflow-auto scrollbar-force bg-white ind-lightbox ind-darktable">
      <table class="border-separate border-spacing-0 bg-white ind-darktable" style="table-layout:fixed;width:100%;">
        <thead>
          <tr>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900" style="width:110px;">日期</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900" style="width:120px;">公司</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900" style="width:280px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">场站</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-left text-sm font-semibold text-slate-900" style="width:220px;">逆变器</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-1 text-left text-sm font-semibold text-slate-900" style="width:122px;">时间</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-1 text-left text-sm font-semibold text-slate-900" style="width:84px;">窗口</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:90px;">支路总数</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:100px;">负电流支路</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:100px;">零电流支路</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:100px;">波动支路</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:100px;">负电流次数</th>
            <th scope="col" class="sticky top-0 z-10 border-b border-slate-300 bg-white bg-opacity-75 ind-dark-th py-1.5 px-4 text-right text-sm font-semibold text-slate-900" style="width:100px;">零电流次数</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(r => html`
          <tr class="hover:bg-slate-50 ind-dark-row alarm-row">
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${r.abnormal_date || ''}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap">${r.region_company_name || ''}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap overflow-hidden text-ellipsis" style="max-width:280px;text-overflow:ellipsis;" title=${r.station_name || ''}>${r.station_name || ''}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 whitespace-nowrap overflow-hidden text-ellipsis" style="max-width:220px;text-overflow:ellipsis;" title=${(r.inverter_name || '') + (r.device_id && r.device_id !== r.inverter_name ? ` (${r.device_id})` : '')}>
              ${r.inverter_name || ''}
              ${r.device_id && r.device_id !== r.inverter_name
                ? html`<span class="text-slate-400 text-xs">(${r.device_id})</span>` : ''}
            </td>
            <td class="border-b border-slate-200 py-1.5 px-1 text-xs text-slate-600 whitespace-nowrap">${r.ts || ''}</td>
            <td class="border-b border-slate-200 py-1.5 px-1 text-xs text-slate-600 whitespace-nowrap">${r.time_window || ''}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 text-right whitespace-nowrap">${r.total_branch_cnt ?? 0}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-right whitespace-nowrap ${r.neg_branch_cnt > 0 ? 'text-red-600 font-bold' : 'text-slate-400'}">${r.neg_branch_cnt ?? 0}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-right whitespace-nowrap ${r.zero_branch_cnt > 0 ? 'text-amber-600 font-bold' : 'text-slate-400'}">${r.zero_branch_cnt ?? 0}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-right whitespace-nowrap ${r.fluct_branch_cnt > 0 ? 'text-purple-600 font-bold' : 'text-slate-400'}">${r.fluct_branch_cnt ?? 0}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 text-right whitespace-nowrap">${r.total_neg_seconds ?? 0}</td>
            <td class="border-b border-slate-200 py-1.5 px-4 text-sm text-slate-600 text-right whitespace-nowrap">${r.total_zero_seconds ?? 0}</td>
          </tr>`)}
        </tbody>
      </table>
    </div>`}
    ${total > PV_AB_PAGE_SIZE && html`
      <${Pagination} currentPage=${page} setPageFn=${setPage} totalItems=${total} itemsPerPage=${PV_AB_PAGE_SIZE} />
    `}
    <//>
  <//>
  `;
};

const App = function({}) {
  const [loading, setLoading] = useState(true);
  const [url, setUrl] = useState('/');
  const [user, setUser] = useState('');
  const [showSidebar, setShowSidebar] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);  // 视频设备总开关（来自登录响应）
  const [alarmEventAll, setAlarmEventAll] = useState(true); // 告警事件范围：true=ALARM+RECOVER, false=仅ALARM
  // 告警推送状态：items 新->旧，unread 仅统计非 /wind-alarms 页收到的新 ALARM 事件
  const [alarmItems, setAlarmItems] = useState([]);
  const [alarmUnread, setAlarmUnread] = useState(0);
  const [alarmWsOk, setAlarmWsOk] = useState(false);
  // 自上次快照后实收的告警行数（Alarms 用它把总数基数推成实时总数）
  const [alarmRx, setAlarmRx] = useState(0);
  // 服务端重启会使内存会话失效：连续重连失败时探测到 403 就提示重新登录
  const [alarmAuthLost, setAlarmAuthLost] = useState(false);
  // 主题：ind=工业深色 / classic=经典浅色，持久化在 localStorage.theme（初始值由 index.html 头部脚本写到 html class）
  const [theme, setTheme] = useState(() => document.documentElement.classList.contains('ind-theme') ? 'ind' : 'classic');

  const urlRef = useRef(url);
  urlRef.current = url;

  const logout = () => fetchWithTimeout('api/logout', { method: 'POST', credentials: 'include' }).then(r => setUser('')).catch(() => setUser(''));
  const toggleTheme = () => setTheme(prev => {
    const next = prev === 'ind' ? 'classic' : 'ind';
    document.documentElement.classList.toggle('ind-theme', next === 'ind');
    try { localStorage.setItem('theme', next); } catch (e) {}
    return next;
  });
  const login = r => !r.ok ? setLoading(false) && setUser(null) : r.json()
      .then(r => { setUser(r.user); setVideoEnabled(r.videoEnabled !== false); setAlarmEventAll(r.alarmEventAll !== false); })
      .finally(r => setLoading(false));

  // hash 路由：#/events / #/wind-alarms（Sidebar NavLink 的 href 即锚点）
  useEffect(() => {
    const onHash = () => setUrl(location.hash.slice(1) || '/');
    window.addEventListener('hashchange', onHash);
    onHash();
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // 进入告警页清零未读徽标
  useEffect(() => {
    if (url === '/wind-alarms') setAlarmUnread(0);
  }, [url]);

  // 告警 WS：登录后建连；断线按指数退避重连（2s→30s）；连续失败 3 次时
  // 探测一次会话是否已失效（服务端重启会让内存 session 清空，WS 升级被拒）。
  // 快照(旧->新)倒序入 state；live 增量(旧->新)同样倒序前插。
  useEffect(() => {
    if (!user) return undefined;
    let ws = null;
    let timer = null;
    let disposed = false;
    let failures = 0;
    const connect = () => {
      if (disposed) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}/api/alarms/ws`);
      ws.onopen = () => {
        failures = 0;
        setAlarmAuthLost(false);
        setAlarmWsOk(true);
      };
      ws.onmessage = ev => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'snapshot') {
          setAlarmItems([...(msg.items || [])].reverse().slice(0, ALARM_CAP));
          setAlarmRx(0);
        } else if (msg.type === 'alarm') {
          const fresh = msg.items || [];
          if (fresh.length === 0) return;
          setAlarmItems(prev => [...fresh].reverse().concat(prev).slice(0, ALARM_CAP));
          setAlarmRx(c => c + fresh.length);
          if (urlRef.current !== '/wind-alarms') {
            const n = fresh.filter(x => x.event === 'ALARM').length;
            if (n > 0) setAlarmUnread(u => u + n);
          }
        }
      };
      ws.onclose = () => {
        setAlarmWsOk(false);
        if (disposed) return;
        failures += 1;
        if (failures === 3) {
          fetchWithTimeout('api/alarms/get?page=1&pageSize=1', { credentials: 'include' })
            .then(r => { if (r.status === 403) setAlarmAuthLost(true); })
            .catch(() => {});
        }
        const delay = Math.min(2000 * Math.pow(2, Math.min(failures - 1, 4)), 30000);
        timer = setTimeout(connect, delay);
      };
      ws.onerror = () => {};
    };
    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (ws) ws.close();
      setAlarmWsOk(false);
      setAlarmAuthLost(false);
    };
  }, [user]);

  useEffect(() => {
    fetchWithTimeout('api/login', { method: 'POST', credentials: 'include' }).then(login).catch(() => { setLoading(false); setUser(null); });
  }, []);

  if (loading) return '';  // Show blank page on initial load
  if (!user) return html`<${Login} loginFn=${login} logoIcon=${Logo}
    title="Alarm System Login" />`; // If not logged in, show login screen

  return html`
<div class="h-screen bg-slate-100 ind-shell flex flex-col overflow-hidden">
  <${Sidebar} url=${url} show=${showSidebar} alarmUnread=${alarmUnread} videoEnabled=${videoEnabled} />
  <${Header} logout=${logout} user=${user} showSidebar=${showSidebar} setShowSidebar=${setShowSidebar} theme=${theme} toggleTheme=${toggleTheme} />
  <div class="flex-1 min-h-0 ${showSidebar && 'pl-40'} transition-all duration-300 transform flex flex-col">
    ${url === '/pv-circuit-ab'
      ? html`<${PvCircuitAb} />`
      : url === '/wind-alarms'
        ? html`<${Alarms} items=${alarmItems} wsOk=${alarmWsOk} alarmRx=${alarmRx} authLost=${alarmAuthLost} onReauth=${logout} alarmEventAll=${alarmEventAll} />`
        : (videoEnabled
            ? html`<${Events} />`
            : html`<div class="flex-1 flex items-center justify-center text-slate-400 text-lg">视频设备功能未启用</div>`)}
  <//>
<//>`;
};

window.onerror = (message, source, lineno, colno, error) => {
  console.error('Global Error:', message, source, lineno, colno, error);
  if (error && error.name === 'AbortError') return;
  try {
    const notification = document.createElement('div');
    notification.className = 'fixed top-4 right-4 bg-red-500 text-white px-4 py-3 rounded-lg shadow-lg z-[100]';
    notification.textContent = '系统发生错误，请刷新页面';
    document.body.appendChild(notification);
    setTimeout(() => notification.remove(), 5000);
  } catch (e) {
    console.error('Failed to show error notification:', e);
  }
};

window.addEventListener('unhandledrejection', (event) => {
  console.error('Unhandled Rejection:', event.reason);
  event.preventDefault();
  try {
    const notification = document.createElement('div');
    notification.className = 'fixed top-4 right-4 bg-red-500 text-white px-4 py-3 rounded-lg shadow-lg z-[100]';
    notification.textContent = '请求失败，请检查网络连接';
    document.body.appendChild(notification);
    setTimeout(() => notification.remove(), 5000);
  } catch (e) {
    console.error('Failed to show error notification:', e);
  }
});

render(h(App), document.body);
