'use strict';

/* ===== 抖音去水印助手 前端逻辑 ===== */

const $ = (id) => document.getElementById(id);
const state = { token: null, result: null };

const els = {
  input: $('share-input'),
  btnParse: $('btn-parse'),
  btnPaste: $('btn-paste'),
  btnZip: $('btn-zip'),
  hint: $('parse-hint'),
  loading: $('loading'),
  loadingText: $('loading-text'),
  errorBox: $('error-box'),
  errorText: $('error-text'),
  resultCard: $('result-card'),
  author: $('r-author'),
  desc: $('r-desc'),
  type: $('r-type'),
  avatar: $('r-avatar'),
  body: $('result-body'),
};

/* ---------------- 小工具 ---------------- */

function toast(msg, isError = false) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.toggle('error', isError);
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2800);
}

function showLoading(text) {
  els.loadingText.textContent = text || '正在解析…';
  els.loading.classList.remove('hidden');
}

function hideLoading() {
  els.loading.classList.add('hidden');
}

function showError(msg) {
  els.errorText.textContent = msg || '出错了，请稍后重试';
  els.errorBox.classList.remove('hidden');
  els.errorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function clearError() {
  els.errorBox.classList.add('hidden');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON */
  }
  if (!res.ok || !data || data.ok === false) {
    const msg = (data && data.error) || `请求失败(HTTP ${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------------- 解析 ---------------- */

async function doParse() {
  const text = els.input.value.trim();
  if (!text) {
    toast('请先粘贴抖音分享链接', true);
    els.input.focus();
    return;
  }
  clearError();
  hideResult();
  showLoading('正在解析分享链接…');
  setBusy(true);

  try {
    const data = await fetchJson('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    state.token = data.token;
    state.result = data;
    renderResult(data);
  } catch (e) {
    showError(e.message || '解析失败，请稍后重试');
  } finally {
    hideLoading();
    setBusy(false);
  }
}

function setBusy(busy) {
  els.btnParse.disabled = busy;
  els.btnZip.disabled = busy;
  els.btnPaste.disabled = busy;
}

function hideResult() {
  els.resultCard.classList.add('hidden');
  els.body.innerHTML = '';
}

/* ---------------- 渲染 ---------------- */

function renderResult(data) {
  const isImages = data.type === 'images';
  const label = isImages ? `图文 · ${data.count} 张无水印原图` : '视频 · 无水印 mp4';
  els.author.textContent = data.author || '未知作者';
  els.desc.textContent = data.desc || '';
  els.type.textContent = label;
  els.type.className = 'type-badge' + (isImages ? ' images' : '');
  els.avatar.textContent = data.author ? data.author.slice(0, 1) : '👤';

  const body = document.createElement('div');
  if (isImages) {
    body.className = 'grid';
    for (const item of data.items) {
      const tile = document.createElement('a');
      tile.className = 'tile';
      tile.href = mediaUrl(item, true);
      tile.download = item.file || 'image.jpg';

      const idx = document.createElement('span');
      idx.className = 'tile-index';
      idx.textContent = String(item.i + 1).padStart(2, '0');

      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = `图片 ${item.i + 1}`;
      img.src = mediaUrl(item, false);
      img.referrerPolicy = 'no-referrer';

      const dlBar = document.createElement('span');
      dlBar.className = 'tile-dl';
      const btn = document.createElement('button');
      btn.className = 'btn btn-primary';
      btn.textContent = '⬇ 下载原图';
      dlBar.appendChild(btn);

      tile.appendChild(idx);
      tile.appendChild(img);
      tile.appendChild(dlBar);

      tile.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toast('开始下载：' + (item.file || ''));
        const a = document.createElement('a');
        a.href = mediaUrl(item, true);
        a.download = item.file || 'image.jpg';
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      body.appendChild(tile);
    }
  } else {
    // 视频
    body.className = 'video-box';
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = mediaUrl(data.items[0], false);

    const actions = document.createElement('div');
    actions.className = 'video-actions';
    const dl = document.createElement('a');
    dl.className = 'btn btn-primary';
    dl.href = mediaUrl(data.items[0], true);
    dl.download = data.items[0].file || 'douyin.mp4';
    dl.textContent = '⬇ 下载无水印视频';
    actions.appendChild(dl);
    body.appendChild(video);
    body.appendChild(actions);
  }

  els.body.innerHTML = '';
  els.body.appendChild(body);
  els.resultCard.classList.remove('hidden');
  els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function mediaUrl(item, download) {
  return `/api/media?t=${encodeURIComponent(state.token)}&i=${encodeURIComponent(item.i)}&dl=${download ? 1 : 0}`;
}

/* ---------------- 打包下载 ZIP ---------------- */

async function downloadZip() {
  if (!state.token || !state.result) return;
  const ids = state.result.items.map((it) => it.i);
  setBusy(true);
  const old = els.btnZip.textContent;
  els.btnZip.textContent = '⏳ 正在打包下载…';
  try {
    const res = await fetch('/api/zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: state.token, ids }),
    });
    if (!res.ok) {
      let msg = `打包失败(HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j && j.error) msg = j.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `douyin_${state.result.aweme_id || 'download'}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('打包完成，开始下载 ZIP');
  } catch (e) {
    toast(e.message || '打包失败', true);
  } finally {
    els.btnZip.textContent = old;
    setBusy(false);
  }
}

/* ---------------- 剪贴板 ---------------- */

async function pasteClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    if (text && text.trim()) {
      els.input.value = text.trim();
      toast('已从剪贴板粘贴');
      els.input.focus();
    } else {
      toast('剪贴板为空', true);
    }
  } catch {
    toast('无法读取剪贴板，请手动 Ctrl+V 粘贴', true);
    els.input.focus();
  }
}

/* ---------------- 事件绑定 ---------------- */
els.btnParse.addEventListener('click', doParse);
els.btnPaste.addEventListener('click', pasteClipboard);
els.btnZip.addEventListener('click', downloadZip);

els.input.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') doParse();
});

// 回车或输入时若有残留错误先清除
els.input.addEventListener('input', () => {
  if (!els.errorBox.classList.contains('hidden')) clearError();
});
