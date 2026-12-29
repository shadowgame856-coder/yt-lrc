// ?view=obs：OBS 純字幕模式（index.html 開頭判斷網址後，在 <html> 加上 obs-view 這個 class）
const IS_OBS_VIEW = document.documentElement.classList.contains("obs-view");

let player = null;
let ytReady = false;
let pendingVideoId = null;
let lyrics = [];
let rawLrcText = "";
let lastActiveIdx = -2;
let charTimers = [];

let timerRunning = false;
let elapsedMs = 0;
let lastPerf = performance.now();

const modeSelect = document.getElementById("modeSelect");
const styleButtons = [...document.querySelectorAll(".style-btn")];
let currentStyle = "focus-box";

function syncStyleButtons() {
    styleButtons.forEach(btn => {
        const isSelected = btn.dataset.style === currentStyle;
        btn.classList.toggle("secondary", !isSelected);
    });
}
syncStyleButtons();

const timerBar = document.getElementById("timerBar");
const timerText = document.getElementById("timerText");
const timerSeek = document.getElementById("timerSeek");
// 計時器滑桿長度：依影片長度或 LRC 最後一行時間自動調整；兩者都沒有時用預設 10 分鐘
const TIMER_DEFAULT_MAX_MS = 10 * 60 * 1000;
const TIMER_TAIL_MS = 5000;   // LRC 最後一行之後多留 5 秒，讓最後一句播得完
let timerMaxMs = TIMER_DEFAULT_MAX_MS;

function getVideoDurationMs() {
    if (!currentVideoId || !ytReady || !player || typeof player.getDuration !== "function") return 0;
    const sec = Number(player.getDuration());   // 影片資訊載入前會是 0
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

function computeTimerMax() {
    const videoMs = getVideoDurationMs();
    const lastLineMs = lyrics.length ? lyrics[lyrics.length - 1].timeMs + TIMER_TAIL_MS : 0;
    // 兩者都有時取較長的，確保每一句歌詞都拉得到
    const ms = Math.max(videoMs, lastLineMs);
    return ms > 0 ? Math.ceil(ms / 1000) * 1000 : TIMER_DEFAULT_MAX_MS;
}

function updateTimerMax() {
    const next = computeTimerMax();
    if (next === timerMaxMs) return;
    timerMaxMs = next;
    timerSeek.max = String(next);
    if (elapsedMs > next) elapsedMs = next;
    if (!seeking) timerSeek.value = elapsedMs;
}
let seeking = false;

function formatTimer(ms) {
    const totalSec = Math.max(0, ms / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = (totalSec % 60).toFixed(1).padStart(4, "0");
    return `${String(min).padStart(2, "0")}:${sec}`;
}

const statusEl = document.getElementById("statusText");
const currentLineEl = document.getElementById("currentLine");
const nextLineEl = document.getElementById("nextLine");
const placeholderHint = document.getElementById("placeholderHint");
const lyricOverlay = document.getElementById("lyricOverlay");
const playerWrap = document.getElementById("playerWrap");
const offsetText = document.getElementById("offsetText");
let offsetMs = 0;   // 字幕偏移（毫秒）：正數讓字幕晚出現，負數讓字幕早出現
const pasteLrcInput = document.getElementById("pasteLrcInput");
const lrcPreviewList = document.getElementById("lrcPreviewList");

const layoutPresets = [
    { top: "10%", left: "6%", dir: "vertical", baseSize: 48, stepMs: 160 },
    { top: "10%", right: "6%", dir: "vertical", baseSize: 48, stepMs: 160 },
    { top: "14%", left: "6%", dir: "horizontal", baseSize: 42, stepMs: 130 },
    { bottom: "12%", left: "6%", dir: "horizontal", baseSize: 40, stepMs: 130 }
];

// 拉大大小字反差，讓重點大字跳出時明顯突出
const sizeScales = [1.32, 0.82, 1.24, 0.86, 1.36, 0.8];
const staggerPattern = [
    { dx: 0, dy: 0, tilt: -3 },
    { dx: 12, dy: 8, tilt: 4 },
    { dx: -9, dy: 12, tilt: -4.5 },
    { dx: 14, dy: 5, tilt: 3 },
    { dx: -7, dy: 10, tilt: -3.5 },
    { dx: 10, dy: 13, tilt: 4.5 }
];

function calcFittedFontSize(text, preset) {
    const len = [...text].length;
    const overlayW = lyricOverlay.clientWidth || 900;
    const overlayH = lyricOverlay.clientHeight || 300;
    let size = preset.baseSize;

    // 預留最大倍率（1.36）的安全空間，避免大字撐破框線
    if (preset.dir === "vertical") {
        const maxUsableH = overlayH * 0.72;
        if (len > 0) {
            const fitByHeight = Math.floor(maxUsableH / (len * 1.35));
            size = Math.min(size, fitByHeight);
        }
        size = Math.max(20, Math.min(size, 54));
    } else {
        const maxUsableW = overlayW * 0.82;
        if (len > 0) {
            const fitByWidth = Math.floor(maxUsableW / (len * 1.28));
            size = Math.min(size, fitByWidth);
        }
        size = Math.max(22, Math.min(size, 50));
    }

    return size;
}

if (!IS_OBS_VIEW) {
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    document.body.appendChild(tag);
}

window.onYouTubeIframeAPIReady = function () {
    player = new YT.Player("player", {
        height: "100%",
        width: "100%",
        videoId: "",
        playerVars: {
            rel: 0,
            modestbranding: 1
        },
        events: {
            onReady: () => {
                ytReady = true;
                applyYtAudio();
                if (pendingVideoId) {
                    player.loadVideoById(pendingVideoId);
                    pendingVideoId = null;
                }
            },
            // 每部影片開始播放時套用一次音量與速度（之後在 YouTube 播放器裡自己調的不會被蓋掉）
            onStateChange: (e) => {
                if (e.data === 1 && ytAudioAppliedFor !== currentVideoId) {
                    ytAudioAppliedFor = currentVideoId;
                    applyYtAudio();
                }
            },
            // YouTube 只支援固定幾種速度：以實際生效的速度為準
            onPlaybackRateChange: (e) => {
                const rate = Number(e.data);
                if (getMode() === "yt" && rate > 0) {
                    audioSettings.speed = rate;
                    syncAudioBar();
                }
            }
        }
    });
};

function extractVideoId(input) {
    const trimmed = input.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    try {
        const url = new URL(trimmed);
        if (url.hostname.includes("youtu.be")) {
            return url.pathname.replace("/", "").slice(0, 11);
        }
        if (url.searchParams.get("v")) {
            return url.searchParams.get("v").slice(0, 11);
        }
        const parts = url.pathname.split("/").filter(Boolean);
        const embedIdx = parts.findIndex(p => p === "embed" || p === "live" || p === "shorts");
        if (embedIdx !== -1 && parts[embedIdx + 1]) {
            return parts[embedIdx + 1].slice(0, 11);
        }
    } catch (_) { }
    return null;
}

// 自動整理複製來的 LRC 文字
function normalizePastedLrc(rawText) {
    const lines = rawText.split(/\r?\n/);
    const timeTagRegex = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g;
    const onlyTimeRegex = /^(\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\])+$/;
    const junkRegex = /mojim|魔鏡歌詞網|更多更詳盡歌詞/i;
    const result = [];

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || junkRegex.test(trimmed)) continue;

        if (onlyTimeRegex.test(trimmed)) {
            let j = i + 1;
            while (j < lines.length) {
                const candidate = lines[j].trim();
                if (!candidate || junkRegex.test(candidate)) {
                    j++;
                    continue;
                }
                if (/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/.test(candidate)) {
                    result.push(trimmed);
                    i = j - 1;
                    break;
                }
                const cleanedLyric = candidate.replace(timeTagRegex, "").replace(/\s+/g, "").trim();
                if (cleanedLyric) {
                    result.push(`${trimmed} ${cleanedLyric}`);
                }
                i = j;
                break;
            }
            if (j >= lines.length) result.push(trimmed);
            continue;
        }

        const tags = trimmed.match(timeTagRegex);
        if (tags && tags.length > 0) {
            const lyricPart = trimmed.replace(timeTagRegex, "").replace(/\s+/g, "").trim();
            if (lyricPart) {
                result.push(`${tags.join("")} ${lyricPart}`);
            }
            continue;
        }
    }

    return result.join("\n");
}

// ===== Mojim API 搜尋與歌詞取回 =====
const API_CONFIG = {
    base: "https://mojim.org/api/v1",
    searchPath: "/search?q={q}&limit=30",
    lyricsPath: "/song/{id}"
};
const songQueryInput = document.getElementById("songQuery");
const searchResultsEl = document.getElementById("searchResults");
const videoResultsEl = document.getElementById("videoResults");
const resultsGrid = document.getElementById("resultsGrid");

// ===== 設定 Drawer =====
const settingsDrawer = document.getElementById("settingsDrawer");
const drawerBackdrop = document.getElementById("drawerBackdrop");
const openSettingsBtn = document.getElementById("openSettingsBtn");

function isDrawerOpen() {
    return settingsDrawer.classList.contains("open");
}

function setDrawer(open) {
    settingsDrawer.classList.toggle("open", open);
    drawerBackdrop.classList.toggle("open", open);
    settingsDrawer.setAttribute("aria-hidden", String(!open));
    if (open) {
        setTimeout(() => ytApiKeyInput.focus(), 60);
    } else if (settingsDrawer.contains(document.activeElement)) {
        openSettingsBtn.focus();   // 關閉後把焦點還給「設定」按鈕
    }
}

openSettingsBtn.addEventListener("click", () => setDrawer(true));
document.getElementById("closeSettingsBtn").addEventListener("click", () => setDrawer(false));
drawerBackdrop.addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || askDialog.open) return;   // 提示視窗開著時，Esc 只關提示視窗
    if (isDrawerOpen()) setDrawer(false);       // 設定開著時先關設定
    else if (isHelpOpen()) setHelp(false);      // 再按一次 Esc 關使用說明
});

// ===== 頁面內的提示視窗 =====
// 不用瀏覽器內建的 prompt／confirm：那種視窗開著時整個網頁會停住，本機音檔會跳針。
const askDialog = document.getElementById("askDialog");
const askForm = document.getElementById("askForm");
const askMessage = document.getElementById("askMessage");
const askInput = document.getElementById("askInput");
const askOkBtn = document.getElementById("askOkBtn");
const askCancelBtn = document.getElementById("askCancelBtn");
let askResolve = null;

// input 不是 null 時要使用者輸入文字（回傳文字，取消回傳 null）；否則是確認（回傳 true／false）
function askUser({ message, input = null, okText = "確定", cancelText = "取消", danger = false }) {
    if (askResolve) finishAsk(false);   // 上一個還沒回答：當作取消
    return new Promise(resolve => {
        const isInput = input !== null;
        askMessage.textContent = message;
        askInput.hidden = !isInput;
        askInput.value = isInput ? input : "";
        askOkBtn.textContent = okText;
        askOkBtn.className = danger ? "danger" : "";
        askCancelBtn.textContent = cancelText;
        askResolve = (ok) => resolve(isInput ? (ok ? askInput.value : null) : ok);
        askDialog.showModal();
        if (isInput) { askInput.focus(); askInput.select(); } else askOkBtn.focus();
    });
}

function finishAsk(ok) {
    const resolve = askResolve;
    askResolve = null;
    if (askDialog.open) askDialog.close();
    if (resolve) resolve(ok);
}

askForm.addEventListener("submit", (e) => { e.preventDefault(); finishAsk(true); });
askCancelBtn.addEventListener("click", () => finishAsk(false));
askDialog.addEventListener("cancel", (e) => { e.preventDefault(); finishAsk(false); });   // Esc

// ===== 使用說明：浮動視窗（不擋操作，可拖曳移動、拖曳右下角調整大小，位置與大小會記住） =====
const helpPanel = document.getElementById("helpPanel");
const helpHead = helpPanel.querySelector(".float-panel-head");
const helpBody = helpPanel.querySelector(".float-panel-body");
const openHelpBtn = document.getElementById("openHelpBtn");
const HELP_RECT_STORAGE = "helpPanelRect";
const HELP_EDGE = 8;   // 視窗和畫面邊緣至少保留的距離

function isHelpOpen() {
    return helpPanel.classList.contains("open");
}

// 讓整個視窗留在畫面內（大小由 CSS 限制不超過畫面），不會拖到找不到
function placeHelpPanel(left, top) {
    const maxLeft = Math.max(HELP_EDGE, window.innerWidth - helpPanel.offsetWidth - HELP_EDGE);
    const maxTop = Math.max(HELP_EDGE, window.innerHeight - helpPanel.offsetHeight - HELP_EDGE);
    helpPanel.style.left = `${Math.round(Math.min(Math.max(HELP_EDGE, left), maxLeft))}px`;
    helpPanel.style.top = `${Math.round(Math.min(Math.max(HELP_EDGE, top), maxTop))}px`;
}

function saveHelpRect() {
    store.set("localStorage", HELP_RECT_STORAGE, JSON.stringify({
        left: helpPanel.offsetLeft, top: helpPanel.offsetTop,
        width: helpPanel.offsetWidth, height: helpPanel.offsetHeight
    }));
}

function restoreHelpRect() {
    let saved = null;
    try { saved = JSON.parse(store.get("localStorage", HELP_RECT_STORAGE) || "null"); } catch (_) { }
    if (saved && saved.width > 0 && saved.height > 0) {
        helpPanel.style.width = `${saved.width}px`;
        helpPanel.style.height = `${saved.height}px`;
        placeHelpPanel(saved.left, saved.top);
    } else {
        // 第一次打開：放在右上角，蓋住字幕預覽而不是控制面板
        placeHelpPanel(window.innerWidth - helpPanel.offsetWidth - 24, 72);
    }
}

function setHelp(open) {
    helpPanel.classList.toggle("open", open);
    helpPanel.setAttribute("aria-hidden", String(!open));
    openHelpBtn.setAttribute("aria-expanded", String(open));
    if (open) {
        restoreHelpRect();
        helpBody.scrollTop = 0;   // 每次都從第一段開始看
        helpPanel.focus({ preventScroll: true });
    } else if (helpPanel.contains(document.activeElement)) {
        openHelpBtn.focus();      // 關閉後把焦點還給「使用說明」按鈕
    }
}

openHelpBtn.addEventListener("click", () => setHelp(!isHelpOpen()));
document.getElementById("closeHelpBtn").addEventListener("click", () => setHelp(false));

// 拖曳標題列移動視窗
let helpDrag = null;
helpHead.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    helpDrag = { dx: e.clientX - helpPanel.offsetLeft, dy: e.clientY - helpPanel.offsetTop };
    helpHead.setPointerCapture(e.pointerId);
    helpPanel.classList.add("dragging");
    e.preventDefault();
});
helpHead.addEventListener("pointermove", (e) => {
    if (helpDrag) placeHelpPanel(e.clientX - helpDrag.dx, e.clientY - helpDrag.dy);
});
function endHelpDrag() {
    if (!helpDrag) return;
    helpDrag = null;
    helpPanel.classList.remove("dragging");
    saveHelpRect();
}
helpHead.addEventListener("pointerup", endHelpDrag);
helpHead.addEventListener("pointercancel", endHelpDrag);

// 拖曳右下角調整大小後記住大小
if ("ResizeObserver" in window) {
    let resizeTimer = null;
    new ResizeObserver(() => {
        if (!isHelpOpen() || helpDrag) return;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(saveHelpRect, 300);
    }).observe(helpPanel);
}

// 瀏覽器視窗變小時，把說明視窗拉回畫面內
window.addEventListener("resize", () => {
    if (isHelpOpen()) placeHelpPanel(helpPanel.offsetLeft, helpPanel.offsetTop);
});

// 顯示／隱藏切換（YouTube 金鑰、OBS 密碼共用）
function bindRevealToggle(input, btn) {
    btn.addEventListener("click", () => {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.textContent = show ? "隱藏" : "顯示";
        btn.setAttribute("aria-pressed", String(show));
    });
}

// 讀寫瀏覽器儲存空間（無痕模式等無法使用時不報錯）
const store = {
    get(area, k) { try { return window[area].getItem(k); } catch (_) { return null; } },
    set(area, k, v) { try { window[area].setItem(k, v); } catch (_) { } },
    remove(area, k) { try { window[area].removeItem(k); } catch (_) { } }
};

// ----- YouTube API 金鑰：長期保存（localStorage）或僅限本次工作階段（sessionStorage）-----
const YT_KEY_STORAGE = "ytDataApiKey";
const YT_SESSION_PREF = "ytKeySessionOnly";
const ytApiKeyInput = document.getElementById("ytApiKeyInput");
const ytKeySessionOnly = document.getElementById("ytKeySessionOnly");
const ytKeyStorageNote = document.getElementById("ytKeyStorageNote");

function getYtApiKey() {
    return ytApiKeyInput.value.trim();
}

function updateYtKeyNote() {
    ytKeyStorageNote.className = "storage-note";
    if (!getYtApiKey()) {
        ytKeyStorageNote.textContent = "尚未設定金鑰";
    } else if (ytKeySessionOnly.checked) {
        ytKeyStorageNote.classList.add("session");
        ytKeyStorageNote.textContent = "金鑰只存在這個分頁，關閉後自動清除";
    } else {
        ytKeyStorageNote.classList.add("saved");
        ytKeyStorageNote.textContent = "金鑰已保存在這個瀏覽器，下次開啟會自動帶入";
    }
}

// 依目前選項寫到對的地方，另一邊一律刪除，避免兩邊都留著金鑰
function saveYtKey() {
    const key = getYtApiKey();
    store.remove("localStorage", YT_KEY_STORAGE);
    store.remove("sessionStorage", YT_KEY_STORAGE);
    if (key) store.set(ytKeySessionOnly.checked ? "sessionStorage" : "localStorage", YT_KEY_STORAGE, key);
    updateYtKeyNote();
}

ytKeySessionOnly.checked = store.get("localStorage", YT_SESSION_PREF) === "1";
ytApiKeyInput.value = store.get(ytKeySessionOnly.checked ? "sessionStorage" : "localStorage", YT_KEY_STORAGE) || "";
updateYtKeyNote();

ytApiKeyInput.addEventListener("input", saveYtKey);
ytKeySessionOnly.addEventListener("change", () => {
    store.set("localStorage", YT_SESSION_PREF, ytKeySessionOnly.checked ? "1" : "0");
    saveYtKey();
    statusEl.textContent = ytKeySessionOnly.checked
        ? "YouTube API 金鑰改為僅限本次工作階段。"
        : "YouTube API 金鑰改為長期保存在這個瀏覽器。";
});

bindRevealToggle(ytApiKeyInput, document.getElementById("toggleKeyBtn"));

document.getElementById("clearKeyBtn").addEventListener("click", () => {
    ytApiKeyInput.value = "";
    saveYtKey();
    ytApiKeyInput.focus();
    statusEl.textContent = "已清除 YouTube API 金鑰。";
});

const YT_MAX_RESULTS = 8;
let videoAbort = null;
let currentVideoId = null;
let videoAutoLoaded = false;
const videoSearchCache = new Map();
let searchAbort = null;
let lyricsAbort = null;

function buildApiUrl(pathTemplate, vars) {
    const base = API_CONFIG.base.replace(/\/+$/, "");
    const path = pathTemplate.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(vars[k] ?? ""));
    return /^https?:\/\//i.test(path) ? path : base + (path.startsWith("/") ? "" : "/") + path;
}

async function apiGet(url, signal) {
    let res;
    try {
        res = await fetch(url, { signal, headers: { Accept: "application/json, text/plain, */*" } });
    } catch (err) {
        if (err.name === "AbortError") throw err;
        throw new Error("無法連線到 API（可能是網路問題，或 API 不允許瀏覽器直接呼叫／CORS 限制）");
    }
    if (!res.ok) throw new Error(`API 回應錯誤 HTTP ${res.status}`);
    const text = await res.text();
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("json") || /^\s*[\[{]/.test(text)) {
        try { return JSON.parse(text); } catch (_) { }
    }
    return text;
}

function firstField(obj, keys) {
    if (!obj || typeof obj !== "object") return "";
    for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
    }
    return "";
}

function namesToText(v) {
    if (Array.isArray(v)) return v.map(namesToText).filter(Boolean).join(" / ");
    if (v && typeof v === "object") return String(v.name || v.title || "");
    return v ? String(v) : "";
}

function pickResultArray(data, depth = 0) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== "object" || depth > 3) return [];
    for (const k of ["results", "songs", "items", "list", "tracks", "data", "result", "hits"]) {
        const v = data[k];
        if (Array.isArray(v)) return v;
        if (v && typeof v === "object") {
            const inner = pickResultArray(v, depth + 1);
            if (inner.length) return inner;
        }
    }
    return [];
}

function normalizeSong(item) {
    if (!item || typeof item !== "object") return null;
    return {
        id: String(firstField(item, ["id", "songId", "song_id", "sid", "lyricId", "lyricsId", "lyric_id", "lyrics_id"]) || ""),
        title: String(firstField(item, ["title", "name", "song", "songName", "song_name", "trackName"]) || "（未命名）"),
        artist: namesToText(firstField(item, ["artist", "artists", "singer", "singers", "artistName", "artist_name"])),
        album: namesToText(firstField(item, ["album", "albumName", "album_name"])),
        lyricsUrl: String(firstField(item, ["lrcUrl", "lrc_url", "lyricsUrl", "lyrics_url", "lyricUrl"]) || ""),
        inlineLrc: extractLrc(item)
    };
}

const LRC_TAG_TEST = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/;

function msToLrcTag(ms) {
    const total = Math.max(0, Math.round(ms));
    const min = Math.floor(total / 60000);
    const sec = Math.floor((total % 60000) / 1000);
    const cs = Math.floor((total % 1000) / 10);
    return `[${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(cs).padStart(2, "0")}]`;
}

function lineArrayToLrc(arr) {
    const msKeys = ["timeMs", "time_ms", "startTimeMs", "start_ms", "startMs", "ms"];
    const secKeys = ["time", "start", "startTime", "start_time", "t", "seconds"];
    const textKeys = ["text", "line", "words", "content", "lyric", "lyrics"];
    const rows = [];
    let usesMsKey = false;

    for (const l of arr) {
        if (!l || typeof l !== "object") continue;
        const text = firstField(l, textKeys);
        if (typeof text !== "string") continue;
        let raw = firstField(l, msKeys);
        if (raw !== "") usesMsKey = true; else raw = firstField(l, secKeys);
        if (raw === "") continue;
        let value;
        if (typeof raw === "string" && raw.includes(":")) {
            const m = raw.match(/(\d+):(\d+)(?:[.:](\d+))?/);
            if (!m) continue;
            value = { ms: (+m[1]) * 60000 + (+m[2]) * 1000 + parseInt((m[3] || "0").padEnd(3, "0").slice(0, 3), 10) };
        } else {
            const n = Number(raw);
            if (!Number.isFinite(n)) continue;
            value = { num: n };
        }
        rows.push({ value, text });
    }
    if (!rows.length) return "";

    const nums = rows.filter(r => r.value.num !== undefined).map(r => r.value.num);
    const treatAsSec = !usesMsKey && nums.length > 0 && Math.max(...nums) < 3600;
    return rows.map(r => {
        const ms = r.value.ms !== undefined ? r.value.ms : (treatAsSec ? r.value.num * 1000 : r.value.num);
        return `${msToLrcTag(ms)} ${r.text}`;
    }).join("\n");
}

function extractLrc(data, depth = 0) {
    if (data === null || data === undefined || depth > 4) return "";
    if (typeof data === "string") return LRC_TAG_TEST.test(data) ? data : "";
    if (Array.isArray(data)) {
        if (data.length && data.every(x => typeof x === "string")) {
            const joined = data.join("\n");
            return LRC_TAG_TEST.test(joined) ? joined : "";
        }
        return lineArrayToLrc(data);
    }
    if (typeof data === "object") {
        const preferred = ["synced_lrc", "lrc", "syncedLyrics", "synced_lyrics", "synced", "lrcText", "lyric", "lyrics", "lines", "content", "data", "result"];
        for (const k of preferred) {
            if (k in data) {
                const found = extractLrc(data[k], depth + 1);
                if (found) return found;
            }
        }
        for (const [k, v] of Object.entries(data)) {
            if (preferred.includes(k)) continue;
            if (typeof v === "string" && /lrc|synced/i.test(k) && LRC_TAG_TEST.test(v)) return v;
            if (v && typeof v === "object") {
                const found = extractLrc(v, depth + 1);
                if (found) return found;
            }
        }
    }
    return "";
}

function applyLrcText(text, sourceLabel) {
    const cleaned = normalizePastedLrc(text);
    pasteLrcInput.value = cleaned;
    rawLrcText = cleaned;
    rebuildLyrics();
    const lineCount = lyrics.filter(l => l.text).length;
    if (lineCount === 0) {
        statusEl.textContent = `「${sourceLabel}」的歌詞裡沒有可用的時間軸。`;
        return false;
    }
    statusEl.textContent = `已載入「${sourceLabel}」共 ${lineCount} 行時間軸歌詞（偏移 ${formatOffset(offsetMs)}）。`;
    return true;
}

function renderSearchResults(songs) {
    searchResultsEl.innerHTML = "";
    if (!songs.length) {
        const li = document.createElement("li");
        li.className = "empty";
        li.textContent = "找不到符合的歌曲，請換個關鍵字試試。";
        searchResultsEl.appendChild(li);
        return;
    }
    songs.forEach(song => {
        const li = document.createElement("li");
        const title = document.createElement("span");
        title.className = "song-title";
        title.textContent = song.title;
        const meta = document.createElement("span");
        meta.className = "song-meta";
        meta.textContent = [song.artist, song.album].filter(Boolean).join(" · ");
        li.append(title, meta);
        li.addEventListener("click", () => {
            searchResultsEl.querySelectorAll("li.selected").forEach(el => el.classList.remove("selected"));
            li.classList.add("selected");
            loadSongLyrics(song);
        });
        searchResultsEl.appendChild(li);
    });
}

function decodeHtmlEntities(str) {
    const t = document.createElement("textarea");
    t.innerHTML = str;
    return t.value;
}

async function fetchYouTubeVideos(q, signal) {
    const apiKey = getYtApiKey();
    if (!apiKey) throw new Error("請先在「設定」輸入 YouTube API 金鑰");
    const params = new URLSearchParams({
        part: "snippet",
        type: "video",
        videoEmbeddable: "true",
        maxResults: String(YT_MAX_RESULTS),
        q,
        key: apiKey
    });
    let res;
    try {
        res = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, { signal });
    } catch (err) {
        if (err.name === "AbortError") throw err;
        throw new Error("無法連線到 YouTube API");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const reason = data?.error?.errors?.[0]?.reason;
        if (reason === "quotaExceeded") throw new Error("YouTube API 今日配額已用完");
        if (reason === "keyInvalid" || /API key not valid/i.test(data?.error?.message || "")) throw new Error("YouTube API 金鑰無效，請確認後重新輸入");
        const detailReason = (data?.error?.details || []).map(d => d?.reason).find(Boolean);
        const code = detailReason || reason || data?.error?.status || "";
        const hints = {
            SERVICE_DISABLED: "此金鑰所屬專案尚未啟用 YouTube Data API v3",
            accessNotConfigured: "此金鑰所屬專案尚未啟用 YouTube Data API v3",
            API_KEY_SERVICE_BLOCKED: "金鑰的「API 限制」沒有包含 YouTube Data API v3",
            API_KEY_HTTP_REFERRER_BLOCKED: "金鑰的「網站限制」不允許目前這個網址",
            API_KEY_INVALID: "金鑰無效"
        };
        const msg = data?.error?.message || `YouTube API 錯誤 HTTP ${res.status}`;
        throw new Error(hints[code] ? `${hints[code]}（${code}）` : (code ? `${msg}（${code}）` : msg));
    }
    return (data.items || [])
        .filter(it => it.id?.videoId)
        .map(it => ({
            id: it.id.videoId,
            title: decodeHtmlEntities(it.snippet?.title || ""),
            channel: decodeHtmlEntities(it.snippet?.channelTitle || ""),
            thumb: it.snippet?.thumbnails?.medium?.url || it.snippet?.thumbnails?.default?.url || ""
        }));
}

function renderVideoResults(videos, emptyText) {
    videoResultsEl.innerHTML = "";
    if (!videos.length) {
        const li = document.createElement("li");
        li.className = "empty";
        li.textContent = emptyText || "找不到相關影片。";
        videoResultsEl.appendChild(li);
        return;
    }
    videos.forEach(v => {
        const li = document.createElement("li");
        li.dataset.videoId = v.id;
        if (v.id === currentVideoId) li.classList.add("selected");
        const img = document.createElement("img");
        img.src = v.thumb || `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
        img.alt = "";
        img.loading = "lazy";
        const info = document.createElement("div");
        info.className = "video-info";
        const title = document.createElement("span");
        title.className = "song-title";
        title.textContent = v.title;
        const meta = document.createElement("span");
        meta.className = "song-meta";
        meta.textContent = v.channel;
        info.append(title, meta);
        li.append(img, info);
        li.addEventListener("click", () => {
            loadVideo(v.id);
            statusEl.textContent = `已載入影片「${v.title}」。`;
        });
        videoResultsEl.appendChild(li);
    });
}

function markSelectedVideo() {
    videoResultsEl.querySelectorAll("li").forEach(li => {
        li.classList.toggle("selected", li.dataset.videoId === currentVideoId);
    });
}

async function searchLyricsPart(q, signal) {
    const data = await apiGet(buildApiUrl(API_CONFIG.searchPath, { q }), signal);
    const songs = pickResultArray(data).map(normalizeSong).filter(s => s && (s.id || s.lyricsUrl || s.inlineLrc));
    renderSearchResults(songs);
    return songs.length;
}

async function searchSongs() {
    const q = songQueryInput.value.trim();
    if (!q) {
        statusEl.textContent = "請輸入歌名或歌手再搜尋。";
        return;
    }
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;
    resultsGrid.classList.remove("hidden");
    statusEl.textContent = `搜尋「${q}」的歌詞中...`;
    try {
        const count = await searchLyricsPart(q, signal);
        if (signal.aborted) return;
        if (!videoResultsEl.children.length) renderVideoResults([], "點選左側歌曲後，會自動搜尋對應影片。");
        statusEl.textContent = count
            ? `「${q}」：找到歌詞 ${count} 筆，點選一首載入時間軸並搜尋影片。`
            : `「${q}」沒有歌詞搜尋結果。`;
    } catch (err) {
        if (err.name === "AbortError") return;
        searchResultsEl.innerHTML = "";
        statusEl.textContent = `歌詞搜尋失敗：${err.message}`;
    }
}

async function matchVideoForSong(song) {
    if (getMode() === "audio" && audioName) {
        // 已經在用本機音檔：不搜尋影片，也不會自動切到 YouTube（順便省 API 配額）
        if (videoAbort) videoAbort.abort();
        renderVideoResults([], "目前使用本機音檔，沒有搜尋影片。");
        return;
    }
    if (!getYtApiKey()) {
        renderVideoResults([], "請先在「設定」輸入 YouTube API 金鑰，才能搜尋影片。");
        return;
    }
    if (videoAbort) videoAbort.abort();
    videoAbort = new AbortController();
    const signal = videoAbort.signal;
    const q = [song.title, song.artist].filter(Boolean).join(" ");
    renderVideoResults([], `搜尋「${q}」的影片中...`);
    try {
        let videos = videoSearchCache.get(q);
        if (!videos) {
            videos = await fetchYouTubeVideos(q, signal);
            videoSearchCache.set(q, videos);
        }
        if (signal.aborted) return;
        renderVideoResults(videos);
        if ((!currentVideoId || videoAutoLoaded) && videos[0]) {
            loadVideo(videos[0].id, true);
            statusEl.textContent += ` 已自動載入影片「${videos[0].title}」，不對的話可在右側改選。`;
        }
    } catch (err) {
        if (err.name === "AbortError") return;
        renderVideoResults([], `影片搜尋失敗：${err.message}`);
    }
}

async function loadSongLyrics(song) {
    const label = song.artist ? `${song.title} - ${song.artist}` : song.title;
    const meta = { title: song.title, artist: song.artist || "", mojimId: song.id || "" };
    if (song.inlineLrc) {
        if (applyLrcText(song.inlineLrc, label)) { currentSongMeta = meta; clearActivePlaylist(); matchVideoForSong(song); }
        return;
    }
    if (lyricsAbort) lyricsAbort.abort();
    lyricsAbort = new AbortController();
    statusEl.textContent = `取回「${label}」的歌詞中...`;
    try {
        const url = /^https?:\/\//i.test(song.lyricsUrl)
            ? song.lyricsUrl
            : buildApiUrl(API_CONFIG.lyricsPath, { id: song.id });
        const data = await apiGet(url, lyricsAbort.signal);
        const lrc = extractLrc(data);
        if (!lrc) {
            statusEl.textContent = `「${label}」沒有時間軸歌詞（可能只有純文字歌詞），請試試其他版本。`;
            return;
        }
        if (applyLrcText(lrc, label)) { currentSongMeta = meta; clearActivePlaylist(); matchVideoForSong(song); }
    } catch (err) {
        if (err.name === "AbortError") return;
        statusEl.textContent = `取回歌詞失敗：${err.message}`;
    }
}

document.getElementById("searchBtn").addEventListener("click", searchSongs);
songQueryInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        searchSongs();
    }
});

// ===== 播放模式：timer（計時器）／yt（YouTube 內嵌同步）／audio（本機音檔） =====
function getMode() {
    return modeSelect.value;
}

function setMode(mode) {
    modeSelect.value = mode;
    applyModeUI();
}

// 依模式切換顯示的控制項，並停掉不屬於這個模式的播放
function applyModeUI() {
    const mode = getMode();
    timerBar.style.display = mode === "yt" ? "none" : "flex";   // 計時器與本機音檔共用進度列
    ytSourceControls.hidden = mode === "audio";
    audioSourceControls.hidden = mode !== "audio";
    audioBar.hidden = mode === "timer";
    if (mode !== "timer") timerRunning = false;
    if (mode !== "audio" && audioIsPlaying()) audioPause();
    if (mode === "audio" && currentVideoId && ytReady && player && typeof player.pauseVideo === "function") player.pauseVideo();
    if (mode === "yt" && Math.abs(audioSettings.speed * 4 - Math.round(audioSettings.speed * 4)) > 1e-6) {
        audioSettings.speed = Math.round(audioSettings.speed * 4) / 4;   // YouTube 只支援每 0.25 倍一種速度
        applyAudioSettings();
    }
    if (mode === "timer") {
        timerSeek.max = String(timerMaxMs);   // 從音檔模式切回來時，進度列長度改回計時器的
        timerSeek.value = elapsedMs;
    }
    timerBtnState = null;
    syncTimerButton();
    syncAudioBar();
    lastPerf = performance.now();
    lastActiveIdx = -2;
}

modeSelect.addEventListener("change", () => {
    applyModeUI();
    if (getMode() === "audio" && !audioName) statusEl.textContent = "請按「選取音檔」選擇電腦裡的音檔。";
});

styleButtons.forEach(btn => {
    btn.addEventListener("click", () => {
        const nextStyle = btn.dataset.style;
        if (!nextStyle) return;
        currentStyle = nextStyle;
        syncStyleButtons();
        lastActiveIdx = -2;
        clearLyricBlocks();
        statusEl.textContent = `已切換字幕樣式為「${btn.textContent}」。`;
    });
});

// 開始／暫停按鈕依目前狀態顯示：停止時「▶ 開始計時」（藍），計時中「❚❚ 暫停計時」（灰）
const timerToggleBtn = document.getElementById("timerToggleBtn");
let timerBtnState = null;

// 本機音檔模式共用這一列：按鈕改成「▶ 播放」「❚❚ 暫停」，沒有音檔時整列停用
function syncTimerButton() {
    const isAudio = getMode() === "audio";
    const playing = isAudio ? audioIsPlaying() : timerRunning;
    const noAudio = isAudio && !audioReady;
    const key = `${isAudio}|${playing}|${noAudio}`;
    if (timerBtnState === key) return;
    timerBtnState = key;
    if (isAudio) {
        timerToggleBtn.textContent = playing ? "❚❚ 暫停" : "▶ 播放";
    } else {
        timerToggleBtn.textContent = playing ? "❚❚ 暫停計時" : "▶ 開始計時";
    }
    timerToggleBtn.classList.toggle("secondary", playing);
    timerToggleBtn.setAttribute("aria-pressed", String(playing));
    timerToggleBtn.disabled = noAudio;
    timerResetBtn.disabled = noAudio;
    timerSeek.disabled = noAudio;
}

timerToggleBtn.addEventListener("click", () => {
    if (getMode() === "audio") {
        toggleAudioPlay();
        return;
    }
    // 已經停在結尾時按「開始」：從頭重新計時，不然會一按就立刻停止
    if (!timerRunning && elapsedMs >= timerMaxMs) {
        elapsedMs = 0;
        timerSeek.value = 0;
        lastActiveIdx = -2;
    }
    timerRunning = !timerRunning;
    lastPerf = performance.now();
    syncTimerButton();
});

const timerResetBtn = document.getElementById("timerResetBtn");
timerResetBtn.addEventListener("click", () => {
    if (getMode() === "audio") {
        audioSeek(0);
    } else {
        elapsedMs = 0;
    }
    timerSeek.value = 0;
    lastActiveIdx = -2;
    clearLyricBlocks();
    setOverlayState({ type: "clear" });
});

timerSeek.addEventListener("input", () => {
    seeking = true;
    if (getMode() === "audio") {
        audioSeek(Number(timerSeek.value) / 1000);
    } else {
        elapsedMs = Number(timerSeek.value);
    }
    lastPerf = performance.now();
    lastActiveIdx = -2;
});
timerSeek.addEventListener("change", () => {
    seeking = false;
    lastPerf = performance.now();
});

function loadVideo(id, auto = false) {
    videoAutoLoaded = auto;
    unloadAudio();   // 同一時間只用一種聲音來源
    ytAudioAppliedFor = null;
    setMode("yt");
    if (playerWrap) playerWrap.classList.add("has-video");
    if (ytReady && player) {
        player.loadVideoById(id);
    } else {
        pendingVideoId = id;
    }
    currentVideoId = id;
    document.getElementById("ytInput").value = `https://youtu.be/${id}`;
    lastActiveIdx = -2;
    markSelectedVideo();
}

// 停止並移除目前的影片（不切換模式）
function forgetVideo() {
    if (ytReady && player && typeof player.stopVideo === "function") player.stopVideo();
    pendingVideoId = null;
    currentVideoId = null;
    videoAutoLoaded = false;
    if (playerWrap) playerWrap.classList.remove("has-video");
    document.getElementById("ytInput").value = "";
    markSelectedVideo();
}

// 停止並移除目前的影片，切回計時器模式從 0 待命
function unloadVideo() {
    forgetVideo();
    timerRunning = false;
    elapsedMs = 0;
    setMode("timer");
    timerSeek.value = 0;
    lastActiveIdx = -2;
}

document.getElementById("clearVideoBtn").addEventListener("click", () => {
    const hadVideo = !!currentVideoId;
    unloadVideo();
    statusEl.textContent = hadVideo ? "已移除影片，切回計時器模式。" : "已清除影片網址。";
});

// ===== 本機音檔＋音訊調整（音量、音高、速度） =====
// 音檔整首解碼後交給 SoundTouchJS 的 PitchShifter 處理：音高與速度分開調整，再經過音量送到喇叭。
// 音高元件從 CDN 載入；載入失敗時改用一般 <audio> 播放（可調音量與速度，不能調音高）。
// 音檔只在這台電腦處理，不會上傳。
const SOUNDTOUCH_MODULE_URLS = [
    "https://cdn.jsdelivr.net/npm/soundtouchjs@0.1.30/dist/soundtouch.js",
    "https://esm.sh/soundtouchjs@0.1.30"
];
const SHIFTER_BUFFER_SIZE = 4096;   // 每次處理的取樣數：大一點比較不怕畫面忙碌時斷音
const SHIFTER_START_DELAY = 0.19;   // 按播放到真正出聲約 0.19 秒（4096 緩衝＋處理延遲，實測），字幕時間會扣掉這段
const PITCH_MIN = -6;
const PITCH_MAX = 6;
const SPEED_MIN = 0.5;
const SPEED_MAX = 2;
const SPEED_STEP = 0.05;      // 本機音檔：滑桿每格 0.05 倍
const YT_SPEED_STEP = 0.25;   // YouTube 只支援 0.5、0.75、1、1.25、1.5 這幾種速度

const ytSourceControls = document.getElementById("ytSourceControls");
const audioSourceControls = document.getElementById("audioSourceControls");
const audioFileInput = document.getElementById("audioFileInput");
const audioFileNameEl = document.getElementById("audioFileName");
const audioBar = document.getElementById("audioBar");
const volumeSlider = document.getElementById("volumeSlider");
const volumeText = document.getElementById("volumeText");
const muteBtn = document.getElementById("muteBtn");
const pitchGroup = document.getElementById("pitchGroup");
const pitchSlider = document.getElementById("pitchSlider");
const pitchText = document.getElementById("pitchText");
const pitchResetBtn = document.getElementById("pitchResetBtn");
const speedSlider = document.getElementById("speedSlider");
const speedText = document.getElementById("speedText");
const speedResetBtn = document.getElementById("speedResetBtn");

const audioEl = new Audio();       // 備用：音高元件載入失敗時用一般播放
audioEl.preload = "auto";
let audioName = "";          // 目前載入的音檔檔名
let audioUrl = "";           // 備用播放的暫時網址（blob:），換檔或清除時釋放
let audioEngine = "";        // "shifter"（可調音高）或 "element"（備用）
let audioReady = false;      // 音檔讀取、解碼完成，可以播放
let audioLoadToken = 0;      // 換檔時用來作廢還在解碼的上一個檔案
let audioCtx = null;
let audioGain = null;
let audioBuffer = null;
let shifter = null;
let shifterPlaying = false;
let shifterEnded = false;
let shifterClock = { pos: 0, at: 0 };   // 歌曲時間 pos 對應到 AudioContext 時間 at（播放中依速度往前推算）
let pitchFailReason = "";
let soundTouchLib = null;
let pendingAudioName = "";   // 從歌單播放時，等使用者重選的檔名
let ytAudioAppliedFor = null;
const audioSettings = { volume: 100, muted: false, pitch: 0, speed: 1 };

function clampNum(v, min, max) {
    return Math.min(max, Math.max(min, v));
}

function formatPitch(n) {
    return n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0";
}

function formatSpeed(v) {
    return `${Number(v).toFixed(2)}x`;
}

function loadSoundTouch() {
    if (!soundTouchLib) {
        soundTouchLib = (async () => {
            for (const url of SOUNDTOUCH_MODULE_URLS) {
                try {
                    const mod = await import(url);
                    if (mod && mod.PitchShifter) return mod;
                } catch (err) {
                    console.warn("音高元件載入失敗：", url, err);
                }
            }
            throw new Error("音高元件載入失敗（需要網路連線），目前只能調整音量和速度。");
        })();
        soundTouchLib.catch(() => { soundTouchLib = null; });   // 下次選檔再試一次
    }
    return soundTouchLib;
}

function ensureAudioCtx() {
    if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new Ctx();
        audioGain = audioCtx.createGain();
        audioGain.connect(audioCtx.destination);
    }
    return audioCtx;
}

// 播放到結尾（PitchShifter 已經沒有聲音可以輸出）
function onShifterEnd() {
    if (!shifterPlaying) return;
    shifter.disconnect();
    shifterPlaying = false;
    shifterEnded = true;
    anchorShifterClock(audioDuration());
}

// ----- 兩種播放方式共用的操作 -----
function audioIsPlaying() {
    if (audioEngine === "shifter") return shifterPlaying;
    if (audioEngine === "element") return !audioEl.paused;
    return false;
}

function audioDuration() {
    if (audioEngine === "shifter" && audioBuffer) return audioBuffer.duration;
    if (audioEngine === "element" && Number.isFinite(audioEl.duration)) return audioEl.duration;
    return 0;
}

// 目前「聽到」歌曲的第幾秒（變速時也是歌曲本身的時間，字幕才對得上）。
// PitchShifter 會先多讀約半秒到緩衝區，它回報的讀取位置比實際聽到的早；
// 所以改用 AudioContext 的時鐘，從按下播放（或跳轉、變速）那一刻依速度往前推算。
function audioCurrentTime() {
    if (audioEngine === "element") return audioEl.currentTime;
    if (audioEngine !== "shifter" || !shifter) return 0;
    let t = shifterClock.pos;
    if (shifterPlaying && audioCtx) t += Math.max(0, audioCtx.currentTime - shifterClock.at) * audioSettings.speed;
    return clampNum(t, 0, audioDuration());
}

// 從現在起重新對時（跳轉、變速、開始播放時）
function anchorShifterClock(pos, startDelay = 0) {
    // 喇叭本身的輸出延遲（藍牙耳機等會比較大）也一併扣掉
    const outLatency = startDelay && audioCtx ? (audioCtx.outputLatency || 0) : 0;
    shifterClock = { pos, at: audioCtx ? audioCtx.currentTime + startDelay + outLatency : 0 };
}

function audioSeek(sec) {
    if (audioEngine === "element") {
        audioEl.currentTime = sec;
    } else if (audioEngine === "shifter" && shifter) {
        const dur = audioDuration();
        const t = clampNum(sec, 0, dur);
        shifter.percentagePlayed = dur > 0 ? t / dur : 0;   // 這個屬性實際上要給 0–1 的比例；同時清掉緩衝區
        anchorShifterClock(t, shifterPlaying ? SHIFTER_START_DELAY : 0);
        shifterEnded = false;
    }
}

function audioPause() {
    if (audioEngine === "element") {
        audioEl.pause();
    } else if (audioEngine === "shifter" && shifterPlaying) {
        const t = audioCurrentTime();
        shifter.disconnect();
        shifterPlaying = false;
        audioSeek(t);   // 緩衝區裡已讀但還沒播出的部分丟掉，繼續播放時從聽到的地方接著播
    }
}

async function audioPlay() {
    if (audioEngine === "element") {
        if (audioEl.ended) audioEl.currentTime = 0;   // 播完再按播放：從頭開始
        await audioEl.play();
    } else if (audioEngine === "shifter" && shifter && !shifterPlaying) {
        if (audioCtx.state !== "running") await audioCtx.resume();
        if (shifterEnded || audioCurrentTime() >= audioDuration() - 0.05) audioSeek(0);
        anchorShifterClock(shifterClock.pos, SHIFTER_START_DELAY);
        shifter.connect(audioGain);
        shifterPlaying = true;
    }
}

function pitchUnavailableReason() {
    if (getMode() === "yt") return "YouTube 影片無法調整音高，請改用本機音檔。";
    if (audioEngine === "element") return pitchFailReason || "音高元件載入失敗，目前只能調整音量和速度。";
    return "";
}

// 把音量、音高、速度套用到本機音檔與 YouTube 播放器
function applyAudioSettings() {
    const vol = audioSettings.muted ? 0 : audioSettings.volume / 100;
    if (audioGain) audioGain.gain.value = vol;
    if (shifter) {
        shifter.pitchSemitones = audioSettings.pitch;
        shifter.tempo = audioSettings.speed;   // 改變速度不影響音高
    }
    audioEl.volume = vol;
    audioEl.preservesPitch = true;   // 備用播放：變速時保持原本音高
    audioEl.defaultPlaybackRate = audioSettings.speed;
    audioEl.playbackRate = audioSettings.speed;
    applyYtAudio();
    syncAudioBar();
}

function applyYtAudio() {
    if (!ytReady || !player || typeof player.setVolume !== "function") return;
    player.setVolume(audioSettings.volume);
    if (audioSettings.muted) player.mute(); else player.unMute();
    if (currentVideoId && typeof player.setPlaybackRate === "function") player.setPlaybackRate(audioSettings.speed);
}

function syncAudioBar() {
    volumeSlider.value = audioSettings.volume;
    volumeText.textContent = String(audioSettings.volume);
    muteBtn.textContent = audioSettings.muted ? "已靜音" : "靜音";
    muteBtn.setAttribute("aria-pressed", String(audioSettings.muted));

    const reason = pitchUnavailableReason();
    pitchSlider.value = audioSettings.pitch;
    pitchText.textContent = `${formatPitch(audioSettings.pitch)} 半音`;
    pitchSlider.disabled = !!reason;
    pitchResetBtn.disabled = !!reason;
    pitchGroup.classList.toggle("is-disabled", !!reason);
    const pitchTip = reason || `以半音為單位，範圍 ${formatPitch(PITCH_MIN)} 到 ${formatPitch(PITCH_MAX)}`;
    pitchGroup.querySelectorAll("label, input, .audio-value").forEach(el => { el.title = pitchTip; });

    // YouTube 只能用固定幾種速度：滑桿改成每格 0.25
    speedSlider.step = String(getMode() === "yt" ? YT_SPEED_STEP : SPEED_STEP);
    speedSlider.value = audioSettings.speed;
    speedText.textContent = formatSpeed(audioSettings.speed);
}

function setVolume(v) {
    audioSettings.volume = Math.round(clampNum(Number(v) || 0, 0, 100));
    audioSettings.muted = false;   // 拖動音量時自動取消靜音
    applyAudioSettings();
}

function setPitch(v) {
    audioSettings.pitch = Math.round(clampNum(Number(v) || 0, PITCH_MIN, PITCH_MAX));
    applyAudioSettings();
}

function setSpeed(v) {
    if (audioEngine === "shifter" && shifterPlaying) anchorShifterClock(audioCurrentTime());   // 以舊速度算到現在，之後用新速度
    audioSettings.speed = Math.round(clampNum(Number(v) || 1, SPEED_MIN, SPEED_MAX) * 100) / 100;
    applyAudioSettings();
}

// 從歌單套用這首的音量、音高、速度（舊曲目沒有記錄音量時，維持目前音量）
function applyItemAudioSettings(item) {
    audioSettings.pitch = Math.round(clampNum(Number(item.pitch) || 0, PITCH_MIN, PITCH_MAX));
    audioSettings.speed = Math.round(clampNum(Number(item.speed) || 1, SPEED_MIN, SPEED_MAX) * 100) / 100;
    const vol = Number(item.volume);
    if (item.volume !== undefined && item.volume !== "" && Number.isFinite(vol)) {
        audioSettings.volume = Math.round(clampNum(vol, 0, 100));
        audioSettings.muted = false;
    }
    ytAudioAppliedFor = null;
    applyAudioSettings();
}

async function loadAudioFile(file) {
    forgetVideo();   // 同一時間只用一種聲音來源
    unloadAudio();
    const token = ++audioLoadToken;
    audioName = file.name;
    audioFileNameEl.textContent = audioName;
    audioFileNameEl.title = audioName;
    const expected = pendingAudioName;
    pendingAudioName = "";
    setMode("audio");
    statusEl.textContent = `讀取音檔「${audioName}」中...`;

    try {
        const lib = await loadSoundTouch();
        const ctx = ensureAudioCtx();
        const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
        if (token !== audioLoadToken) return;   // 讀取期間已換別的檔案
        audioBuffer = buffer;
        shifter = new lib.PitchShifter(ctx, buffer, SHIFTER_BUFFER_SIZE, onShifterEnd);
        anchorShifterClock(0);
        audioEngine = "shifter";
        pitchFailReason = "";
    } catch (err) {
        if (token !== audioLoadToken) return;
        console.warn("改用一般播放：", err);
        pitchFailReason = /元件/.test(err.message)
            ? err.message
            : "這個音檔無法調整音高（瀏覽器無法解碼），目前只能調整音量和速度。";
        audioUrl = URL.createObjectURL(file);
        audioEl.src = audioUrl;
        audioEl.load();
        audioEngine = "element";
    }
    audioReady = true;
    applyAudioSettings();
    timerBtnState = null;
    syncTimerButton();
    let msg = expected && expected !== audioName
        ? `已載入音檔「${audioName}」（歌單記錄的是「${expected}」，請確認是同一首）。按「▶ 播放」開始。`
        : `已載入音檔「${audioName}」，按「▶ 播放」開始。`;
    if (audioEngine === "element") msg += ` ${pitchFailReason}`;
    statusEl.textContent = msg;
}

function unloadAudio() {
    audioLoadToken++;   // 作廢還在讀取中的檔案
    if (shifter) {
        if (shifterPlaying) shifter.disconnect();
        shifter.off();
        shifter = null;
    }
    audioBuffer = null;
    shifterPlaying = false;
    shifterEnded = false;
    shifterClock = { pos: 0, at: 0 };
    if (audioUrl) {
        audioEl.pause();
        audioEl.removeAttribute("src");
        audioEl.load();
        URL.revokeObjectURL(audioUrl);
        audioUrl = "";
    }
    audioEngine = "";
    audioReady = false;
    audioName = "";
    audioFileNameEl.textContent = "尚未選取音檔";
    audioFileNameEl.title = "";
    timerBtnState = null;
}

async function toggleAudioPlay() {
    if (!audioReady) return;
    if (audioIsPlaying()) {
        audioPause();
        return;
    }
    try {
        await audioPlay();
        const reason = pitchUnavailableReason();
        if (reason && audioSettings.pitch !== 0) statusEl.textContent = reason;
    } catch (err) {
        statusEl.textContent = `無法播放這個音檔：${err.message}`;
    }
}

audioFileInput.addEventListener("change", () => {
    const file = audioFileInput.files && audioFileInput.files[0];
    audioFileInput.value = "";   // 之後選同一個檔案也會觸發
    if (file) loadAudioFile(file);
});

audioEl.addEventListener("error", () => {
    if (audioEngine !== "element" || !audioName) return;
    statusEl.textContent = `無法播放「${audioName}」，這個瀏覽器可能不支援這種音檔格式，請換成 mp3、m4a 或 wav。`;
});

document.getElementById("clearAudioBtn").addEventListener("click", () => {
    const had = !!audioName;
    unloadAudio();
    applyModeUI();
    statusEl.textContent = had ? "已移除音檔，可以再按「選取音檔」換一首。" : "目前沒有音檔。";
});

volumeSlider.addEventListener("input", () => setVolume(volumeSlider.value));
muteBtn.addEventListener("click", () => {
    audioSettings.muted = !audioSettings.muted;
    applyAudioSettings();
});
pitchSlider.addEventListener("input", () => setPitch(pitchSlider.value));
pitchResetBtn.addEventListener("click", () => setPitch(0));
speedSlider.addEventListener("input", () => setSpeed(speedSlider.value));
speedResetBtn.addEventListener("click", () => setSpeed(1));
applyModeUI();   // 預設為本機音檔模式：依模式顯示控制項

// 清除搜尋文字與搜尋結果
document.getElementById("clearSearchBtn").addEventListener("click", () => {
    if (searchAbort) searchAbort.abort();
    if (videoAbort) videoAbort.abort();
    songQueryInput.value = "";
    searchResultsEl.innerHTML = "";
    videoResultsEl.innerHTML = "";
    resultsGrid.classList.add("hidden");
    songQueryInput.focus();
    statusEl.textContent = "已清除搜尋。";
});

document.getElementById("loadYtBtn").addEventListener("click", () => {
    const id = extractVideoId(document.getElementById("ytInput").value);
    if (!id) {
        statusEl.textContent = "無法辨識這個 YouTube 網址或影片 ID，請重新確認。";
        return;
    }
    loadVideo(id);
    statusEl.textContent = `已載入 YouTube 影片 ID：${id}`;
});

function parseLRC(text, offsetMs = 0) {
    const lines = text.split(/\r?\n/);
    const timeRegex = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    const result = [];

    for (const rawLine of lines) {
        const matches = [...rawLine.matchAll(timeRegex)];
        if (matches.length === 0) continue;

        const textPart = rawLine.replace(timeRegex, "").trim();

        for (const m of matches) {
            const min = parseInt(m[1], 10);
            const sec = parseInt(m[2], 10);
            const fracStr = (m[3] || "0").padEnd(3, "0");
            const ms = parseInt(fracStr, 10);
            const timeMs = Math.max(0, min * 60000 + sec * 1000 + ms + offsetMs);
            result.push({ timeMs, text: textPart });
        }
    }

    return result.sort((a, b) => a.timeMs - b.timeMs);
}

// ===== 動態歌詞：顯示加上偏移後的時間，點一行跳到那一句，播放中的那行會亮起來 =====
const SEEK_LEAD_MS = 50;   // YouTube 跳轉常會停在早一點點的位置，多跳 0.05 秒避免顯示成上一句
let lrcPreviewIdx = -1;

function renderLrcPreview() {
    if (!lrcPreviewList) return;
    lrcPreviewIdx = -1;
    const frag = document.createDocumentFragment();
    lyrics.forEach((item, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lrc-preview-item";
        btn.dataset.idx = String(idx);
        const timeSpan = document.createElement("span");
        timeSpan.className = "lrc-preview-time";
        timeSpan.textContent = formatTimer(item.timeMs);   // 已加上偏移，和計時器顯示的時間一致
        const textSpan = document.createElement("span");
        textSpan.className = "lrc-preview-text";
        textSpan.textContent = item.text || "（間奏）";
        if (!item.text) btn.classList.add("is-gap");
        btn.append(timeSpan, textSpan);
        frag.appendChild(btn);
    });
    lrcPreviewList.replaceChildren(frag);
    lrcPreviewList.scrollTop = 0;
}

// 只捲動清單本身（不用 scrollIntoView，避免整個控制面板跟著跳）
function highlightLrcPreview(idx) {
    if (!lrcPreviewList || idx === lrcPreviewIdx) return;
    lrcPreviewList.querySelector(".lrc-preview-item.is-active")?.classList.remove("is-active");
    lrcPreviewIdx = idx;
    const el = idx >= 0 ? lrcPreviewList.children[idx] : null;
    if (!el) return;
    el.classList.add("is-active");
    const target = el.offsetTop - (lrcPreviewList.clientHeight - el.offsetHeight) / 2;
    lrcPreviewList.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
}

if (lrcPreviewList) lrcPreviewList.addEventListener("click", (e) => {
    const btn = e.target.closest(".lrc-preview-item");
    if (!btn) return;
    const item = lyrics[Number(btn.dataset.idx)];
    if (!item) return;
    const mode = getMode();
    if (mode === "timer") {
        elapsedMs = Math.min(item.timeMs, timerMaxMs);
        timerSeek.value = elapsedMs;
        lastPerf = performance.now();
    } else if (mode === "audio") {
        if (!audioReady) {
            statusEl.textContent = "目前是本機音檔模式但沒有載入音檔，請先按「選取音檔」。";
            return;
        }
        audioSeek((item.timeMs + SEEK_LEAD_MS) / 1000);
    } else if (currentVideoId && ytReady && player && typeof player.seekTo === "function") {
        player.seekTo((item.timeMs + SEEK_LEAD_MS) / 1000, true);
    } else {
        statusEl.textContent = "目前是 YouTube 模式但沒有載入影片，請先載入影片或切回計時器。";
        return;
    }
    lastActiveIdx = -2;   // 下一次更新時立刻重畫字幕
});

function rebuildLyrics() {
    if (!rawLrcText) return;
    const offset = offsetMs;
    lyrics = parseLRC(rawLrcText, offset);
    lastActiveIdx = -2;
    renderLrcPreview();
    statusEl.textContent = `已載入 ${lyrics.length} 行歌詞（偏移 ${formatOffset(offset)}）。`;
}

document.getElementById("lrcFileInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (ev) => {
        rawLrcText = String(ev.target?.result || "");
        pasteLrcInput.value = rawLrcText;
        currentSongMeta = { title: file.name.replace(/\.[^.]+$/, ""), artist: "", mojimId: "" };
        clearActivePlaylist();
        rebuildLyrics();
    };
    reader.readAsText(file, "UTF-8");
});

// 比對兩份 LRC 是否為同一首：去掉時間標記後，新歌詞有一半以上的句子在舊歌詞裡出現，就算同一首
// （修錯字、調整幾句時間仍算同一首；整份換成別首歌則不算）
function lyricLineSet(text) {
    return new Set(String(text || "").split(/\r?\n/)
        .map(l => l.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, "").replace(/\s+/g, ""))
        .filter(Boolean));
}

function isSameSongLyrics(oldText, newText) {
    const oldSet = lyricLineSet(oldText);
    const newSet = lyricLineSet(newText);
    if (!oldSet.size || !newSet.size) return false;
    let shared = 0;
    newSet.forEach(line => { if (oldSet.has(line)) shared++; });
    return shared / newSet.size >= 0.5;
}

// 「整理並套用」：整理歌詞框的內容並套用；成功回傳 true（加入歌單時也會用到）
function applyPastedLrc() {
    const raw = pasteLrcInput.value;
    if (!raw.trim()) {
        statusEl.textContent = "請先在貼上區貼入歌詞內容。";
        return false;
    }
    const cleanedText = normalizePastedLrc(raw);
    if (!cleanedText) {
        statusEl.textContent = "歌詞框裡找不到時間軸（例如 [00:12.34]），請確認貼上的是 LRC 格式。";
        return false;
    }
    const sameSong = isSameSongLyrics(rawLrcText, cleanedText);
    pasteLrcInput.value = cleanedText;
    rawLrcText = cleanedText;
    rebuildLyrics();
    // 貼上的是另一首歌：忘掉原本記住的歌名與 Mojim ID，加入歌單時才會詢問歌名、不會覆蓋上一首
    if (!sameSong) {
        currentSongMeta = null;
        clearActivePlaylist();
    }
    statusEl.textContent = `已自動整理並套用 ${lyrics.length} 行歌詞。`;
    return true;
}

document.getElementById("cleanAndApplyBtn").addEventListener("click", applyPastedLrc);

document.getElementById("downloadCleanedBtn").addEventListener("click", () => {
    const textToSave = (pasteLrcInput.value || rawLrcText || "").trim();
    if (!textToSave) {
        statusEl.textContent = "目前沒有可下載的歌詞內容。";
        return;
    }
    const blob = new Blob([textToSave + "\n"], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "lyrics.lrc";
    a.click();
    URL.revokeObjectURL(url);
});

document.getElementById("clearPasteBtn").addEventListener("click", () => {
    pasteLrcInput.value = "";
    rawLrcText = "";
    lyrics = [];
    lastActiveIdx = -2;
    renderLrcPreview();
    clearLyricBlocks();
    placeholderHint.classList.remove("hidden");
    currentLineEl.textContent = "等待歌詞與播放進度...";
    nextLineEl.textContent = "";
    setOverlayState({ type: "clear" });
    currentSongMeta = null;   // 已經沒有載入任何歌：忘掉歌名
    clearActivePlaylist();    // 拿掉歌單上的 ▶
    statusEl.textContent = "已清空歌詞與時間軸。";
});

function formatOffset(ms) {
    return `${ms > 0 ? "+" : ""}${ms} ms`;
}

document.querySelectorAll(".offset-buttons button").forEach(btn => {
    btn.addEventListener("click", () => {
        const val = btn.dataset.offset;
        offsetMs = val === "reset" ? 0 : offsetMs + Number(val);
        offsetText.textContent = formatOffset(offsetMs);
        rebuildLyrics();
        statusEl.textContent = rawLrcText
            ? `偏移已調整為 ${formatOffset(offsetMs)}。`
            : `偏移已設定為 ${formatOffset(offsetMs)}，載入歌詞後套用。`;
    });
});

function clearLyricBlocks() {
    charTimers.forEach(id => clearTimeout(id));
    charTimers = [];
    lyricOverlay.querySelectorAll(".lyric-block, .soft-wave-line, .sparkle-dot, .blur-pop-column").forEach(el => el.remove());
}

function renderFocusBlock(lineText, lineIdx) {
    const preset = layoutPresets[lineIdx % layoutPresets.length];
    const fittedSize = calcFittedFontSize(lineText, preset);

    const block = document.createElement("div");
    block.className = `lyric-block ${preset.dir} active`;

    if (preset.top !== undefined) block.style.top = preset.top;
    if (preset.bottom !== undefined) block.style.bottom = preset.bottom;
    if (preset.left !== undefined) block.style.left = preset.left;
    if (preset.right !== undefined) block.style.right = preset.right;

    const chars = [...lineText];
    chars.forEach((ch, idx) => {
        const scale = sizeScales[(idx + lineIdx) % sizeScales.length];
        const stagger = staggerPattern[(idx * 2 + lineIdx) % staggerPattern.length];
        const charSize = Math.max(18, Math.round(fittedSize * scale));

        const dx = preset.dir === "vertical" ? stagger.dx : Math.round(stagger.dx * 0.35);
        const dy = preset.dir === "horizontal" ? stagger.dy : Math.round(stagger.dy * 0.4);
        const tilt = stagger.tilt;
        const boxTilt = ((idx + lineIdx) % 2 === 0 ? 1 : -1) * (5 + ((idx * 3 + lineIdx) % 5));

        const cell = document.createElement("div");
        cell.className = "char-cell";
        cell.style.setProperty("--size", `${charSize}px`);
        cell.style.setProperty("--offset-x", `${dx}px`);
        cell.style.setProperty("--offset-y", `${dy}px`);
        cell.style.setProperty("--tilt", `${tilt}deg`);

        const box = document.createElement("span");
        box.className = "focus-box";
        box.style.setProperty("--box-tilt", `${boxTilt}deg`);

        const span = document.createElement("span");
        span.className = "char-text";
        span.textContent = ch;

        cell.appendChild(box);
        cell.appendChild(span);
        block.appendChild(cell);

        const t = setTimeout(() => {
            cell.classList.add("show");
        }, idx * preset.stepMs);
        charTimers.push(t);
    });

    lyricOverlay.appendChild(block);
}

function renderSoftWaveLine(lineText, lineIdx) {
    const chars = [...lineText];
    const count = Math.max(1, chars.length);
    const overlayW = lyricOverlay.clientWidth || 1000;
    const usableW = overlayW * 0.9;

    const fittedSize = Math.max(20, Math.min(44, Math.floor(usableW / (count * 1.32))));
    const gapX = Math.max(6, Math.min(20, Math.round(fittedSize * 0.34)));

    const lineWrap = document.createElement("div");
    lineWrap.className = "soft-wave-line";

    const shiftX = ((lineIdx % 3) - 1) * 18;
    const shiftY = ((lineIdx % 2) === 0 ? 0 : -14);
    lineWrap.style.transform = `translate(calc(-50% + ${shiftX}px), ${shiftY}px)`;

    chars.forEach((ch, idx) => {
        const span = document.createElement("span");
        span.className = "soft-char";
        span.textContent = ch;

        const isAscii = /[A-Za-z0-9']/.test(ch);
        const charSize = isAscii ? Math.max(18, Math.round(fittedSize * 0.85)) : fittedSize;
        const waveOffset = Math.round(Math.sin(idx * 1.15 + lineIdx * 0.9) * 9);

        span.style.setProperty("--size", `${charSize}px`);
        span.style.setProperty("--gap-x", `${gapX}px`);
        span.style.setProperty("--wave-y", `${waveOffset}px`);
        lineWrap.appendChild(span);

        const t = setTimeout(() => {
            span.classList.add("reveal");
        }, idx * 105);
        charTimers.push(t);
    });

    const dotCount = 5;
    for (let d = 0; d < dotCount; d++) {
        const dot = document.createElement("span");
        dot.className = "sparkle-dot";
        dot.style.left = `${14 + ((d * 18 + lineIdx * 11) % 72)}%`;
        dot.style.bottom = `${10 + ((d * 13 + lineIdx * 7) % 22)}%`;
        dot.style.setProperty("--dot-size", `${3.5 + (d % 2) * 2}px`);
        dot.style.setProperty("--dot-dur", `${2.0 + d * 0.3}s`);
        lineWrap.appendChild(dot);
    }

    lyricOverlay.appendChild(lineWrap);
}

function renderBlurPopColumn(lineText, lineIdx) {
    const chars = [...lineText];
    const count = Math.max(1, chars.length);
    const overlayH = lyricOverlay.clientHeight || 800;
    const usableH = overlayH * 0.78;
    const stepMs = 260;

    const fittedSize = Math.max(22, Math.min(54, Math.floor(usableH / (count * 1.16))));

    const col = document.createElement("div");
    col.className = "blur-pop-column";

    const colShiftX = ((lineIdx % 3) - 1) * 48;
    col.style.transform = `translate(calc(-50% + ${colShiftX}px), 0px)`;

    chars.forEach((ch, idx) => {
        const item = document.createElement("div");
        item.className = "blur-pop-item";

        const driftX = ((idx * 3 + lineIdx * 2) % 5 - 2) * 5;
        const driftY = ((idx + lineIdx) % 3 - 1) * 3;
        const flareX = ((idx % 2 === 0 ? 1 : -1) * (14 + ((idx * 7 + lineIdx) % 14)));
        const flareY = ((idx * 5 + lineIdx) % 12) - 4;
        const flareSize = Math.round(fittedSize * 0.85);

        const flare = document.createElement("span");
        flare.className = "blur-flare";
        flare.style.setProperty("--flare-x", `${flareX}px`);
        flare.style.setProperty("--flare-y", `${flareY}px`);
        flare.style.setProperty("--flare-size", `${flareSize}px`);

        const span = document.createElement("span");
        span.className = "blur-pop-char";
        span.textContent = ch;
        span.dataset.char = ch;
        span.style.setProperty("--size", `${fittedSize}px`);
        span.style.setProperty("--drift-x", `${driftX}px`);
        span.style.setProperty("--drift-y", `${driftY}px`);

        item.appendChild(flare);
        item.appendChild(span);
        col.appendChild(item);

        const startAt = idx * stepMs;
        const tFlare = setTimeout(() => {
            item.classList.add("flare-active");
        }, startAt);

        const tChar = setTimeout(() => {
            item.classList.add("show");
        }, startAt + 95);

        charTimers.push(tFlare, tChar);
    });

    lyricOverlay.appendChild(col);
}

function renderLyricLine(lineText, lineIdx) {
    clearLyricBlocks();
    placeholderHint.classList.add("hidden");

    if (currentStyle === "soft-wave") {
        renderSoftWaveLine(lineText, lineIdx);
    } else if (currentStyle === "blur-pop") {
        renderBlurPopColumn(lineText, lineIdx);
    } else {
        renderFocusBlock(lineText, lineIdx);
    }
}

function toggleHud() {
    document.body.classList.toggle("hud-hidden");
}

document.getElementById("toggleHudBtn").addEventListener("click", toggleHud);
document.getElementById("exitHudBtn").addEventListener("click", toggleHud);
window.addEventListener("keydown", (e) => {
    if (IS_OBS_VIEW || isDrawerOpen() || askDialog.open) return;
    const tagName = (e.target?.tagName || "").toLowerCase();
    if (tagName === "input" || tagName === "textarea" || tagName === "select" || e.isComposing) return;
    if (e.key.toLowerCase() === "h") toggleHud();
});

// ===== 歌單：每首存下歌詞、影片、偏移與樣式，點一下就全部套用 =====
const PLAYLIST_STORAGE = "lyricPlaylist";
const STYLE_LABELS = { "focus-box": "樣式1", "soft-wave": "樣式2", "blur-pop": "樣式3" };
const playlistList = document.getElementById("playlistList");
const playlistEmpty = document.getElementById("playlistEmpty");
const playlistCount = document.getElementById("playlistCount");
let playlist = [];               // [{ id, title, artist, mojimId, videoId, audioName, lrc, offset, style, volume, pitch, speed }]
let activePlaylistId = null;     // 目前播放中的曲目
let currentSongMeta = null;      // 目前載入的歌名／歌手（搜尋點選或從歌單播放時記下）

// 載入不是從歌單點的歌（搜尋結果、本機 .lrc、貼上另一首）時，拿掉歌單上的 ▶ 標示
function clearActivePlaylist() {
    if (!activePlaylistId) return;
    activePlaylistId = null;
    renderPlaylist();
}

function newPlaylistId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function normalizeStyle(v) {
    const t = String(v || "").trim().toLowerCase();
    if (STYLE_LABELS[t]) return t;
    if (/3|blur/.test(t)) return "blur-pop";
    if (/2|soft|wave/.test(t)) return "soft-wave";
    return "focus-box";
}

function loadPlaylist() {
    try {
        const data = JSON.parse(store.get("localStorage", PLAYLIST_STORAGE) || "[]");
        playlist = Array.isArray(data) ? data.filter(x => x && x.title) : [];
    } catch (_) {
        playlist = [];
    }
}

function savePlaylist() {
    store.set("localStorage", PLAYLIST_STORAGE, JSON.stringify(playlist));
}

function renderPlaylist() {
    playlistList.innerHTML = "";
    playlist.forEach((item, idx) => {
        const li = document.createElement("li");
        li.className = "playlist-item" + (item.id === activePlaylistId ? " active" : "");
        li.dataset.id = item.id;
        li.draggable = true;
        li.tabIndex = 0;
        li.title = "點一下播放；拖曳可調整順序";

        const num = document.createElement("span");
        num.className = "pl-index";
        num.textContent = item.id === activePlaylistId ? "▶" : String(idx + 1);

        const info = document.createElement("div");
        info.className = "pl-info";
        const title = document.createElement("span");
        title.className = "pl-title";
        title.textContent = item.title;
        const meta = document.createElement("span");
        meta.className = "pl-meta";
        const parts = [];
        if (item.artist) parts.push(item.artist);
        parts.push(item.audioName ? `音檔：${item.audioName}` : item.videoId ? "有影片" : "無影片");
        if (item.offset) parts.push(formatOffset(item.offset));
        if (Number(item.pitch)) parts.push(`音高 ${formatPitch(Number(item.pitch))}`);
        if (Number(item.speed) && Number(item.speed) !== 1) parts.push(formatSpeed(item.speed));
        if (item.volume !== undefined && item.volume !== "" && Number(item.volume) !== 100) parts.push(`音量 ${item.volume}`);
        if (!item.lrc) parts.push(item.mojimId ? "播放時取歌詞" : "沒有歌詞");
        meta.textContent = parts.join(" · ");
        info.append(title, meta);

        const actions = document.createElement("div");
        actions.className = "pl-actions";
        const renameBtn = document.createElement("button");
        renameBtn.type = "button";
        renameBtn.textContent = "✎";
        renameBtn.title = "改名";
        renameBtn.setAttribute("aria-label", `改名：${item.title}`);
        renameBtn.addEventListener("click", (e) => { e.stopPropagation(); renamePlaylistItem(item.id); });
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "pl-delete";
        delBtn.textContent = "✕";
        delBtn.title = "從歌單刪除";
        delBtn.setAttribute("aria-label", `刪除：${item.title}`);
        delBtn.addEventListener("click", (e) => { e.stopPropagation(); deletePlaylistItem(item.id); });
        actions.append(renameBtn, delBtn);

        li.append(num, info, actions);
        li.addEventListener("click", () => playPlaylistItem(item.id));
        li.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); playPlaylistItem(item.id); }
        });
        bindPlaylistDrag(li);
        playlistList.appendChild(li);
    });
    playlistCount.textContent = `${playlist.length} 首`;
    playlistEmpty.classList.toggle("hidden", playlist.length > 0);
}

// 把目前載入的歌詞、影片、偏移與樣式存進歌單；同一首（同 Mojim ID 或同歌名＋歌手）會更新而不重複新增
async function addCurrentToPlaylist() {
    // 歌詞框裡有還沒按「整理並套用」的內容：先自動套用再加入
    const pending = pasteLrcInput.value.trim();
    if (pending && normalizePastedLrc(pending) !== rawLrcText) {
        if (!applyPastedLrc()) return;
    }
    if (!rawLrcText.trim()) {
        statusEl.textContent = "請先載入歌詞（搜尋點選歌曲、在歌詞框貼上 LRC，或選取 .lrc），再加入歌單。";
        return;
    }
    let title = currentSongMeta?.title || "";
    const artist = currentSongMeta?.artist || "";
    if (!title) {
        const guess = lyrics.find(l => l.text)?.text || "";
        title = ((await askUser({ message: "這首歌的名稱？", input: guess, okText: "加入歌單" })) || "").trim();
        if (!title) return;
    }
    const isAudio = getMode() === "audio";
    const entry = {
        title,
        artist,
        mojimId: currentSongMeta?.mojimId || "",
        videoId: isAudio ? "" : (currentVideoId || ""),
        audioName: isAudio ? audioName : "",   // 音檔本身無法存進歌單，只記檔名，播放時請使用者重選
        lrc: rawLrcText,
        offset: offsetMs,
        style: currentStyle,
        volume: audioSettings.volume,
        pitch: isAudio ? audioSettings.pitch : 0,   // 音高只對本機音檔有效
        speed: audioSettings.speed
    };
    const existing = playlist.find(p =>
        (entry.mojimId && p.mojimId === entry.mojimId) || (p.title === title && (p.artist || "") === artist));
    if (existing) {
        Object.assign(existing, entry);
        activePlaylistId = existing.id;
        statusEl.textContent = `已更新歌單中的「${title}」。`;
    } else {
        entry.id = newPlaylistId();
        playlist.push(entry);
        activePlaylistId = entry.id;
        statusEl.textContent = `已加入歌單：「${title}」。`;
    }
    savePlaylist();
    renderPlaylist();
}

async function playPlaylistItem(id) {
    const item = playlist.find(p => p.id === id);
    if (!item) return;
    const label = item.artist ? `${item.title} - ${item.artist}` : item.title;
    activePlaylistId = item.id;
    renderPlaylist();

    // 用本機音檔的曲目：瀏覽器規定網頁不能自己讀回電腦裡的檔案，
    // 所以趁這次點擊直接跳出選檔視窗請使用者重選（要在等待歌詞之前，否則瀏覽器會擋）
    if (item.audioName && audioName !== item.audioName) {
        unloadAudio();
        pendingAudioName = item.audioName;
        audioFileInput.click();
    }

    // 音量、音高、速度
    applyItemAudioSettings(item);

    // 偏移與樣式
    offsetMs = Number(item.offset) || 0;
    offsetText.textContent = formatOffset(offsetMs);
    currentStyle = normalizeStyle(item.style);
    syncStyleButtons();

    // 歌詞：Excel 只填 Mojim ID 時，第一次播放才去抓，抓到後存回歌單
    let lrc = item.lrc || "";
    if (!lrc && item.mojimId) {
        statusEl.textContent = `取回「${label}」的歌詞中...`;
        try {
            const data = await apiGet(buildApiUrl(API_CONFIG.lyricsPath, { id: item.mojimId }));
            lrc = extractLrc(data);
            if (lrc) {
                item.lrc = normalizePastedLrc(lrc);
                savePlaylist();
                renderPlaylist();
            }
        } catch (err) {
            statusEl.textContent = `取回「${label}」的歌詞失敗：${err.message}`;
            return;
        }
        if (activePlaylistId !== item.id) return;   // 等待期間已點了別首
    }
    if (!lrc) {
        statusEl.textContent = `「${label}」沒有歌詞，請在 Excel 填入 LRC 歌詞或 Mojim ID。`;
        return;
    }
    if (!applyLrcText(lrc, label)) return;
    currentSongMeta = { title: item.title, artist: item.artist || "", mojimId: item.mojimId || "" };

    // 聲音來源：本機音檔 → YouTube 影片 → 都沒有就用計時器
    if (item.audioName) {
        forgetVideo();
        setMode("audio");
        if (audioName === item.audioName) {
            audioSeek(0);
            statusEl.textContent += ` 按「▶ 播放」開始播放「${audioName}」。`;
        } else if (audioName) {
            statusEl.textContent += ` 已載入音檔「${audioName}」，按「▶ 播放」開始。`;
        } else {
            statusEl.textContent += ` 這首使用本機音檔「${item.audioName}」，請在跳出的視窗選取這個檔案（沒跳出的話按「選取音檔」）。`;
        }
    } else if (item.videoId) {
        loadVideo(item.videoId);   // 會一併移除上一首的音檔
        statusEl.textContent += " 影片載入中。";
    } else {
        // 停掉上一首的影片或音檔，避免它繼續播放，或被誤存成這首的
        unloadAudio();
        unloadVideo();
        statusEl.textContent += " 這首沒有影片，請用計時器播放。";
    }
    lastActiveIdx = -2;
}

async function renamePlaylistItem(id) {
    const item = playlist.find(p => p.id === id);
    if (!item) return;
    const name = ((await askUser({ message: "新的歌名：", input: item.title, okText: "改名" })) || "").trim();
    if (!name || name === item.title) return;
    item.title = name;
    if (item.id === activePlaylistId && currentSongMeta) currentSongMeta.title = name;
    savePlaylist();
    renderPlaylist();
}

async function deletePlaylistItem(id) {
    const item = playlist.find(p => p.id === id);
    if (!item) return;
    if (!(await askUser({ message: `從歌單刪除「${item.title}」？`, okText: "刪除", danger: true }))) return;
    if (!playlist.includes(item)) return;   // 等待期間已被刪除或歌單被取代
    playlist = playlist.filter(p => p.id !== id);
    if (activePlaylistId === id) activePlaylistId = null;
    savePlaylist();
    renderPlaylist();
    statusEl.textContent = `已從歌單刪除「${item.title}」。`;
}

// 拖曳調整順序
let draggingId = null;
function bindPlaylistDrag(li) {
    li.addEventListener("dragstart", (e) => {
        draggingId = li.dataset.id;
        li.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", draggingId); } catch (_) { }
    });
    li.addEventListener("dragend", () => {
        draggingId = null;
        playlistList.querySelectorAll(".playlist-item").forEach(el => el.classList.remove("dragging", "drop-before", "drop-after"));
    });
    li.addEventListener("dragover", (e) => {
        if (!draggingId || draggingId === li.dataset.id) return;
        e.preventDefault();
        const r = li.getBoundingClientRect();
        const before = e.clientY < r.top + r.height / 2;
        li.classList.toggle("drop-before", before);
        li.classList.toggle("drop-after", !before);
    });
    li.addEventListener("dragleave", () => li.classList.remove("drop-before", "drop-after"));
    li.addEventListener("drop", (e) => {
        e.preventDefault();
        const targetId = li.dataset.id;
        const before = li.classList.contains("drop-before");
        li.classList.remove("drop-before", "drop-after");
        if (!draggingId || draggingId === targetId) return;
        const moving = playlist.find(p => p.id === draggingId);
        playlist = playlist.filter(p => p.id !== draggingId);
        const at = playlist.findIndex(p => p.id === targetId);
        playlist.splice(before ? at : at + 1, 0, moving);
        savePlaylist();
        renderPlaylist();
    });
}

// ----- Excel 匯出／匯入（SheetJS，按下按鈕時才從官方 CDN 載入）-----
const XLSX_SCRIPT_URL = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
const EXCEL_COLUMNS = ["歌名", "歌手", "YouTube 影片", "本機音檔", "偏移(ms)", "字幕樣式", "音量", "音高(半音)", "速度", "Mojim ID", "LRC 歌詞"];
const EXCEL_CELL_LIMIT = 32767;   // Excel 單一儲存格的字數上限
let xlsxLoading = null;

function loadXlsxLibrary() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (!xlsxLoading) {
        xlsxLoading = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = XLSX_SCRIPT_URL;
            s.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("Excel 元件載入不完整")));
            s.onerror = () => { xlsxLoading = null; reject(new Error("無法載入 Excel 元件，請確認網路連線")); };
            document.head.appendChild(s);
        });
    }
    return xlsxLoading;
}

async function exportPlaylistExcel() {
    if (!playlist.length) {
        statusEl.textContent = "歌單是空的，沒有可匯出的曲目。";
        return;
    }
    let XLSX;
    try { XLSX = await loadXlsxLibrary(); } catch (err) { statusEl.textContent = err.message; return; }
    let truncated = 0;
    const rows = playlist.map(p => {
        let lrc = p.lrc || "";
        if (lrc.length > EXCEL_CELL_LIMIT) { lrc = lrc.slice(0, EXCEL_CELL_LIMIT); truncated++; }
        return {
            "歌名": p.title,
            "歌手": p.artist || "",
            "YouTube 影片": p.videoId ? `https://youtu.be/${p.videoId}` : "",
            "本機音檔": p.audioName || "",
            "偏移(ms)": Number(p.offset) || 0,
            "字幕樣式": STYLE_LABELS[normalizeStyle(p.style)],
            "音量": p.volume !== undefined && p.volume !== "" ? Number(p.volume) : "",
            "音高(半音)": Number(p.pitch) || 0,
            "速度": Number(p.speed) || 1,
            "Mojim ID": p.mojimId || "",
            "LRC 歌詞": lrc
        };
    });
    const ws = XLSX.utils.json_to_sheet(rows, { header: EXCEL_COLUMNS });
    ws["!cols"] = [{ wch: 24 }, { wch: 14 }, { wch: 30 }, { wch: 24 }, { wch: 9 }, { wch: 9 }, { wch: 6 }, { wch: 10 }, { wch: 6 }, { wch: 10 }, { wch: 60 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "歌單");
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    XLSX.writeFile(wb, `歌單-${stamp}.xlsx`);
    statusEl.textContent = `已匯出 ${playlist.length} 首到 Excel。` +
        (truncated ? `其中 ${truncated} 首歌詞超過 Excel 儲存格上限，已截斷。` : "");
}

// 依欄位名稱對應（也接受幾種常見寫法），欄位順序不拘
function pickCell(row, names) {
    for (const k of Object.keys(row)) {
        const key = k.replace(/\s+/g, "").toLowerCase();
        if (names.some(n => key === n.replace(/\s+/g, "").toLowerCase())) return row[k];
    }
    return "";
}

async function importPlaylistExcel(file) {
    let XLSX;
    try { XLSX = await loadXlsxLibrary(); } catch (err) { statusEl.textContent = err.message; return; }
    let rows;
    try {
        const wb = XLSX.read(await file.arrayBuffer());
        const ws = wb.Sheets[wb.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
    } catch (_) {
        statusEl.textContent = "無法讀取這個檔案，請確認是 Excel（.xlsx）或 CSV 檔。";
        return;
    }
    const items = rows.map(row => {
        const title = String(pickCell(row, ["歌名", "曲名", "title"]) || "").trim();
        if (!title) return null;
        const video = String(pickCell(row, ["YouTube 影片", "影片", "YouTube", "video", "videoId"]) || "").trim();
        const volRaw = String(pickCell(row, ["音量", "volume"])).trim();
        const vol = parseFloat(volRaw);
        const pitch = parseInt(String(pickCell(row, ["音高(半音)", "音高", "移調", "pitch"])).replace("−", "-"), 10);
        const speed = parseFloat(pickCell(row, ["速度", "speed"]));
        return {
            id: newPlaylistId(),
            title,
            artist: String(pickCell(row, ["歌手", "artist"]) || "").trim(),
            videoId: video ? (extractVideoId(video) || "") : "",
            audioName: String(pickCell(row, ["本機音檔", "音檔", "audio"]) || "").trim(),
            volume: volRaw !== "" && Number.isFinite(vol) ? Math.round(clampNum(vol, 0, 100)) : undefined,
            pitch: Number.isFinite(pitch) ? clampNum(pitch, PITCH_MIN, PITCH_MAX) : 0,
            speed: Number.isFinite(speed) && speed > 0 ? Math.round(clampNum(speed, SPEED_MIN, SPEED_MAX) * 100) / 100 : 1,
            offset: parseInt(pickCell(row, ["偏移(ms)", "偏移", "offset"]), 10) || 0,
            style: normalizeStyle(pickCell(row, ["字幕樣式", "樣式", "style"])),
            mojimId: String(pickCell(row, ["Mojim ID", "Mojim", "mojimId"]) || "").trim(),
            lrc: String(pickCell(row, ["LRC 歌詞", "LRC", "歌詞", "lrc"]) || "").replace(/\r\n?/g, "\n").trim()
        };
    }).filter(Boolean);
    if (!items.length) {
        statusEl.textContent = "檔案裡沒有可匯入的曲目（第一列需要有「歌名」欄位）。";
        return;
    }
    const replace = !playlist.length || await askUser({
        message: `讀到 ${items.length} 首。\n要取代目前的歌單，還是加到目前歌單後面？`,
        okText: "取代目前歌單",
        cancelText: "加到後面"
    });
    playlist = replace ? items : playlist.concat(items);
    if (replace) activePlaylistId = null;
    savePlaylist();
    renderPlaylist();
    statusEl.textContent = `已${replace ? "匯入" : "加入"} ${items.length} 首到歌單。`;
}

document.getElementById("playlistAddBtn").addEventListener("click", addCurrentToPlaylist);
document.getElementById("playlistExportBtn").addEventListener("click", exportPlaylistExcel);
const playlistImportInput = document.getElementById("playlistImportInput");
playlistImportInput.addEventListener("change", () => {
    const file = playlistImportInput.files?.[0];
    playlistImportInput.value = "";   // 清空，讓同一個檔案可以再匯入一次
    if (file) importPlaylistExcel(file);
});

if (!IS_OBS_VIEW) {
    loadPlaylist();
    renderPlaylist();
}

// ===== OBS WebSocket（obs-websocket 5.x，OBS 28 以上內建）=====
// 控制端連到 OBS WebSocket，透過 obs-browser 的 emit_event 把字幕事件送進所有瀏覽器來源。
// OBS 純字幕模式（同一個 index.html 加上 ?view=obs）不需要任何網路連線，只要監聽 window 事件。
const OBS_EVENT_NAME = "lyric-focus";

// SHA-256 → base64（Web Crypto）
// 控制端放在 GitHub Pages（HTTPS），crypto.subtle 一定可用；
// 非 HTTPS 開啟時 Chrome 也會擋下連到本機 OBS 的連線，所以不需要其他備援。
async function sha256Base64(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    let bin = "";
    new Uint8Array(digest).forEach(b => { bin += String.fromCharCode(b); });
    return btoa(bin);
}

// obs-websocket 5 驗證：base64(sha256(base64(sha256(密碼 + salt)) + challenge))
async function obsAuthString(password, salt, challenge) {
    const secret = await sha256Base64(password + salt);
    return sha256Base64(secret + challenge);
}

function createObsClient({ getUrl, getPassword, onStatus, onRequestError, onRequestOk }) {
    let ws = null;
    let identified = false;
    let wanted = false;
    let retryTimer = null;
    let reqId = 0;

    function scheduleRetry(ms) {
        clearTimeout(retryTimer);
        if (wanted) retryTimer = setTimeout(open, ms);
    }

    function open() {
        clearTimeout(retryTimer);
        if (!window.isSecureContext || !window.crypto?.subtle) {
            wanted = false;
            onStatus("error", "請用 HTTPS 網址（GitHub Pages）開啟控制端，才能連線 OBS");
            return;
        }
        if (ws) { const old = ws; ws = null; try { old.close(); } catch (_) { } }
        identified = false;
        onStatus("connecting");
        let sock;
        try {
            sock = new WebSocket(getUrl(), "obswebsocket.json");
        } catch (err) {
            wanted = false;
            onStatus("error", `位址格式錯誤：${err.message}`);
            return;
        }
        ws = sock;

        sock.onmessage = async (ev) => {
            let msg;
            try { msg = JSON.parse(ev.data); } catch (_) { return; }
            if (msg.op === 0) {
                // Hello → Identify（控制端不需要訂閱任何 OBS 事件）
                const d = { rpcVersion: 1, eventSubscriptions: 0 };
                const auth = msg.d?.authentication;
                if (auth) {
                    const pw = getPassword();
                    if (!pw) {
                        wanted = false;
                        ws = null;                 // 先解除綁定，避免 onclose 把錯誤訊息蓋成「未連線」
                        identified = false;
                        sock.close();
                        onStatus("error", "OBS WebSocket 有設定密碼，請輸入密碼");
                        return;
                    }
                    d.authentication = await obsAuthString(pw, auth.salt, auth.challenge);
                }
                sock.send(JSON.stringify({ op: 1, d }));
            } else if (msg.op === 2) {
                identified = true;
                onStatus("connected");
            } else if (msg.op === 7) {
                const st = msg.d?.requestStatus;
                if (st && !st.result) onRequestError(st.comment || `錯誤代碼 ${st.code}`);
                else if (st) onRequestOk();
            }
        };

        sock.onclose = (ev) => {
            if (ws !== sock) return;
            ws = null;
            identified = false;
            if (ev.code === 4009) {
                wanted = false;
                onStatus("error", "OBS WebSocket 密碼錯誤");
                return;
            }
            onStatus(wanted ? "retrying" : "disconnected");
            scheduleRetry(3000);
        };
    }

    return {
        connect() { wanted = true; open(); },
        disconnect() {
            wanted = false;
            clearTimeout(retryTimer);
            if (ws) { const s = ws; ws = null; identified = false; s.close(); }
            onStatus("disconnected");
        },
        // 透過 obs-browser 把事件送進所有瀏覽器來源
        emitToBrowserSources(eventName, data) {
            if (!ws || !identified) return false;
            ws.send(JSON.stringify({
                op: 6,
                d: {
                    requestType: "CallVendorRequest",
                    requestId: `lf-${++reqId}`,
                    requestData: {
                        vendorName: "obs-browser",
                        requestType: "emit_event",
                        requestData: { event_name: eventName, event_data: data }
                    }
                }
            }));
            return true;
        },
        get connected() { return identified; },
        get wanted() { return wanted; }
    };
}

// ----- 控制端：連線設定與字幕同步 -----
const obsUrlInput = document.getElementById("obsUrlInput");
const obsPasswordInput = document.getElementById("obsPasswordInput");
const obsConnectBtn = document.getElementById("obsConnectBtn");
const obsStatusEl = document.getElementById("obsStatus");
const obsStatusMini = document.getElementById("obsStatusMini");
const OBS_STORAGE = "obsWsConfig";

// 同時開了多個控制端時，只讓「最後連上 OBS 的那個」送字幕，避免 OBS 畫面在不同狀態間來回跳
const CONTROL_ID = Math.random().toString(36).slice(2, 10);   // 這個分頁的識別碼
let controlSince = 0;                                         // 這個分頁連上 OBS 的時間
const controlChannel = "BroadcastChannel" in window ? new BroadcastChannel("lyric-focus-control") : null;
let overlayState = { type: "clear" };   // 目前要顯示在 OBS 的狀態
let relayFailed = false;                // OBS 轉送失敗中（例如沒有瀏覽器來源外掛）

try {
    const saved = JSON.parse(localStorage.getItem(OBS_STORAGE) || "{}");
    if (saved.url) obsUrlInput.value = saved.url;
    if (saved.password) obsPasswordInput.value = saved.password;
} catch (_) { }

function saveObsConfig(autoConnect) {
    try {
        localStorage.setItem(OBS_STORAGE, JSON.stringify({
            url: obsUrlInput.value.trim(),
            password: obsPasswordInput.value,
            autoConnect
        }));
    } catch (_) { }
}

const OBS_STATUS_TEXT = {
    connecting: "連線中...",
    connected: "已連線，字幕會同步到 OBS",
    retrying: "連線中斷，重新連線中...",
    disconnected: "未連線"
};

const OBS_MINI_TEXT = {
    connecting: "OBS 連線中",
    connected: "OBS 已連線",
    retrying: "OBS 重新連線中",
    disconnected: "OBS 未連線",
    error: "OBS 連線錯誤"
};

// Drawer 內顯示完整訊息；控制面板頂端只顯示簡短狀態
function setObsStatus(state, text) {
    obsStatusEl.className = `obs-status ${state}`;
    obsStatusEl.textContent = text;
    obsStatusMini.className = `obs-status ${state}`;
    obsStatusMini.textContent = OBS_MINI_TEXT[state] || text;
    obsStatusMini.title = text;
}

const obsClient = createObsClient({
    getUrl: () => obsUrlInput.value.trim() || "ws://127.0.0.1:4455",
    getPassword: () => obsPasswordInput.value,
    onStatus: (state, detail) => {
        setObsStatus(state, state === "error" ? detail : (OBS_STATUS_TEXT[state] || state));
        const on = !!(obsClient && obsClient.wanted);
        obsConnectBtn.textContent = on ? "中斷連線" : "連線 OBS";
        obsConnectBtn.classList.toggle("secondary", on);
        if (state === "connected") {
            relayFailed = false;
            controlSince = Date.now();
            // 通知同一個瀏覽器的其他控制端分頁：由這個分頁接手
            if (controlChannel) controlChannel.postMessage({ type: "takeover", id: CONTROL_ID, since: controlSince });
            sendOverlayState();
        }
        if (state === "error") saveObsConfig(false);
    },
    onRequestError: (reason) => {
        relayFailed = true;
        setObsStatus("error", `OBS 無法轉送字幕：${reason}`);
    },
    onRequestOk: () => {
        if (!relayFailed) return;
        relayFailed = false;
        setObsStatus("connected", OBS_STATUS_TEXT.connected);
    }
});

bindRevealToggle(obsPasswordInput, document.getElementById("obsPwToggleBtn"));

// 複製 OBS 瀏覽器來源網址
const obsSourceUrl = document.getElementById("obsSourceUrl");
const copyObsUrlBtn = document.getElementById("copyObsUrlBtn");
obsSourceUrl.addEventListener("focus", () => obsSourceUrl.select());
copyObsUrlBtn.addEventListener("click", async () => {
    let ok = false;
    try {
        await navigator.clipboard.writeText(obsSourceUrl.value);
        ok = true;
    } catch (_) {
        obsSourceUrl.select();
        try { ok = document.execCommand("copy"); } catch (_) { }
    }
    copyObsUrlBtn.textContent = ok ? "已複製" : "請手動複製";
    setTimeout(() => { copyObsUrlBtn.textContent = "複製"; }, 1500);
});
obsUrlInput.addEventListener("change", () => saveObsConfig(obsClient.wanted));
obsPasswordInput.addEventListener("change", () => saveObsConfig(obsClient.wanted));

obsConnectBtn.addEventListener("click", () => {
    if (obsClient.wanted) {
        obsClient.disconnect();
        saveObsConfig(false);
    } else {
        saveObsConfig(true);
        obsClient.connect();
    }
});

function sendOverlayState() {
    obsClient.emitToBrowserSources(OBS_EVENT_NAME, { ...overlayState, sender: CONTROL_ID, since: controlSince });
}

// 其他分頁接手後，這個分頁中斷連線（仍保留自動連線設定），需要時按「連線 OBS」可再搶回控制
if (controlChannel && !IS_OBS_VIEW) {
    controlChannel.addEventListener("message", (e) => {
        const msg = e.data;
        if (!msg || msg.type !== "takeover" || msg.id === CONTROL_ID || !obsClient.wanted) return;
        obsClient.disconnect();
        setObsStatus("disconnected", "另一個分頁已接手 OBS 控制；要改用這個分頁請按「連線 OBS」");
        obsStatusMini.textContent = "OBS 由其他分頁控制";
    });
}

function setOverlayState(state) {
    overlayState = state;
    sendOverlayState();
}

// 每 2 秒重送目前狀態：OBS 純字幕畫面重新整理或剛加入場景時也能立即對上
setInterval(() => {
    if (!IS_OBS_VIEW && obsClient.connected) sendOverlayState();
}, 2000);

// 開啟頁面時自動連線 OBS：條件是上次按過「連線 OBS」且沒有按「中斷連線」。
// 若上次因密碼錯誤等原因連線失敗，則不自動連線，需手動再按一次。
try {
    if (!IS_OBS_VIEW && JSON.parse(localStorage.getItem(OBS_STORAGE) || "{}").autoConnect) obsClient.connect();
} catch (_) { }

if (!IS_OBS_VIEW) setInterval(() => {
    const nowPerf = performance.now();
    let currentMs = null;
    syncTimerButton();   // 到結尾自動停止、載入影片切到 YouTube 模式時，按鈕文字也跟著更新

    const mode = getMode();
    if (mode === "audio") {
        // 本機音檔：字幕跟著音檔播到的位置走（變速時也對得上）
        const durMs = Math.round(audioDuration() * 1000);
        const posMs = audioReady ? audioCurrentTime() * 1000 : 0;
        if (durMs > 0 && Number(timerSeek.max) !== durMs) timerSeek.max = String(durMs);
        if (!seeking) timerSeek.value = posMs;
        timerText.textContent = `${formatTimer(posMs)} / ${formatTimer(durMs).slice(0, -2)}`;
        lastPerf = nowPerf;
        if (audioReady) currentMs = posMs;
    } else if (mode === "timer") {
        if (timerRunning && !seeking) elapsedMs += nowPerf - lastPerf;
        lastPerf = nowPerf;
        updateTimerMax();   // 歌詞、偏移或影片長度變動時自動更新滑桿長度
        if (elapsedMs >= timerMaxMs) {
            elapsedMs = timerMaxMs;
            timerRunning = false;
        }
        if (!seeking) timerSeek.value = elapsedMs;
        timerText.textContent = `${formatTimer(elapsedMs)} / ${formatTimer(timerMaxMs).slice(0, -2)}`;
        currentMs = elapsedMs;
    } else if (ytReady && player && typeof player.getCurrentTime === "function") {
        currentMs = player.getCurrentTime() * 1000;
    }

    if (currentMs === null || lyrics.length === 0) return;

    let activeIdx = -1;
    for (let i = 0; i < lyrics.length; i++) {
        if (currentMs >= lyrics[i].timeMs) {
            activeIdx = i;
        } else {
            break;
        }
    }

    if (activeIdx === lastActiveIdx) return;
    lastActiveIdx = activeIdx;
    highlightLrcPreview(activeIdx);

    if (activeIdx >= 0 && !lyrics[activeIdx].text) {
        clearLyricBlocks();
        placeholderHint.classList.add("hidden");
        setOverlayState({ type: "clear" });
    } else if (activeIdx >= 0) {
        renderLyricLine(lyrics[activeIdx].text, activeIdx);
        setOverlayState({ type: "line", idx: activeIdx, text: lyrics[activeIdx].text, style: currentStyle });
    } else {
        setOverlayState({ type: "clear" });
        clearLyricBlocks();
        placeholderHint.classList.remove("hidden");
        currentLineEl.textContent = "♪ 前奏準備中 ♪";
        const firstLine = lyrics.find(l => l.text)?.text;
        nextLineEl.textContent = firstLine ? `第一句：${firstLine}` : "";
    }
}, 100);

// ===== OBS 純字幕模式：接收控制端經由 OBS 送來的字幕事件 =====
if (IS_OBS_VIEW) {
    const VALID_STYLES = ["focus-box", "soft-wave", "blur-pop"];
    let lastKey = "";

    // 多個控制端同時連線時（例如兩個瀏覽器），只跟隨最後連上 OBS 的那一個；
    // 它超過 5 秒沒有送資料（已關閉）才改聽其他控制端
    const SENDER_TIMEOUT_MS = 5000;
    let activeSender = null;   // { id, since, lastHeard }

    function acceptSender(state) {
        if (!state.sender) return true;   // 舊版控制端沒有識別碼，照常接受
        const now = Date.now();
        const since = Number(state.since) || 0;
        const isActive = activeSender && state.sender === activeSender.id;
        const isNewer = activeSender && since > activeSender.since;
        const activeGone = activeSender && now - activeSender.lastHeard > SENDER_TIMEOUT_MS;
        if (!activeSender || isActive || isNewer || activeGone) {
            activeSender = { id: state.sender, since: Math.max(since, isActive ? activeSender.since : 0), lastHeard: now };
            return true;
        }
        return false;   // 較早連上的控制端：忽略
    }

    window.addEventListener(OBS_EVENT_NAME, (e) => {
        let state = e.detail;
        if (typeof state === "string") {
            try { state = JSON.parse(state); } catch (_) { return; }
        }
        if (!state || typeof state !== "object") return;
        if (!acceptSender(state)) return;
        const style = VALID_STYLES.includes(state.style) ? state.style : "focus-box";
        const key = state.type === "line" ? `${style}|${state.idx}|${state.text}` : "clear";
        if (key === lastKey) return;   // 控制端每 2 秒重送一次，同一句不重播動畫
        lastKey = key;
        if (state.type === "line" && state.text) {
            currentStyle = style;          // 跟著控制端選的字幕樣式
            renderLyricLine(state.text, Number(state.idx) || 0);
        } else {
            clearLyricBlocks();
        }
    });

    // 在一般瀏覽器開 ?view=obs 時，顯示使用說明
    if (!window.obsstudio) {
        const note = document.createElement("div");
        note.className = "not-in-obs";
        note.innerHTML = "這是 OBS 純字幕模式（?view=obs）。<br>請在 OBS 新增「瀏覽器」來源，網址填這個網址，寬 1920、高 1080。<br>字幕由外部瀏覽器開啟的控制端（不加 ?view=obs）連上 OBS WebSocket 後同步過來。";
        document.body.appendChild(note);
    }
}