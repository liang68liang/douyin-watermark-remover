'use strict';
/**
 * 抖音无水印下载助手 —— 本地服务端（零第三方依赖，纯 Node 实现）
 *
 * 工作流程（借鉴 GitHub 上成熟开源方案，如 belingud/douyin-downloader-skill、
 * boredbar9527/douyin-download-skill 等）：
 *   1. 从分享文本中提取抖音短链（v.douyin.com/...）或作品长链
 *   2. 跟随 302 重定向得到真实作品 URL，解析出 aweme_id 与作品类型(video/note)
 *   3. 请求移动端分享页 https://www.iesdouyin.com/share/{video|note}/{id}/
 *      （带移动 UA + Referer），提取 HTML 中内嵌的 window._ROUTER_DATA JSON
 *   4. 从 item_list 中取出作品详情：
 *        - 图文：images[].url_list / download_url_list，优先选 .jpeg 原图
 *        - 视频：play_addr 的 playwm 地址替换为 play（无水印）
 *      若分享页拿不到，则回退到 web detail API（www.douyin.com/aweme/v1/web/aweme/detail/）
 *   5. 前端经本服务 /api/media 代理回源（带 UA/Referer/Cookie），规避跨域与防盗链
 *
 * 免责声明：本工具仅供学习交流。请只下载你拥有版权或已获授权的作品。
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

// ---------------------------------------------------------------------------
// 基础配置
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

// 移动端 UA（关键：桌面 UA 会被抖音重定向到播放页/推荐流，导致拿不到 _ROUTER_DATA）
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';

// 抖音系域名后缀白名单（代理回源 / 校验重定向目标时使用，防止 SSRF）
const ALLOWED_HOST_SUFFIX = [
  'douyin.com', 'iesdouyin.com', 'snssdk.com', 'douyinpic.com',
  'douyinstatic.com', 'douyinvod.com', 'douyincdn.com', 'byteimg.com',
  'amemv.com', 'douyinliving.com', 'bytecdn.cn', 'ixigua.com', 'zjcdn.com',
  'pstatp.com', 'bytedance.com',
];

function hostAllowed(host) {
  if (!host) return false;
  const h = host.toLowerCase().replace(/:\d+$/, '');
  return ALLOWED_HOST_SUFFIX.some((s) => h === s || h.endsWith('.' + s));
}

// 全局简易 Cookie 罐（ttwid 等），用于 web detail API 回退路径
const cookieJar = new Map(); // name -> value

function absorbCookies(headers) {
  const setCookies = headers && headers['set-cookie'];
  if (!setCookies) return;
  for (const raw of Array.isArray(setCookies) ? setCookies : [setCookies]) {
    const seg = String(raw).split(';')[0];
    const eq = seg.indexOf('=');
    if (eq > 0) cookieJar.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
}

function cookieHeader() {
  const parts = [];
  for (const [k, v] of cookieJar) parts.push(`${k}=${v}`);
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// HTTP 请求工具
// ---------------------------------------------------------------------------
function baseHeaders() {
  const h = {
    'User-Agent': MOBILE_UA,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: 'https://www.douyin.com/',
  };
  const c = cookieHeader();
  if (c) h.Cookie = c;
  return h;
}

/** 发起一次请求，收集完整响应体（带大小上限）。 */
function request(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeout = 15000,
    maxSize = 8 * 1024 * 1024,
    redirects = 0,
  } = opts;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error('无效的 URL'));
    }
    const lib = target.protocol === 'http:' ? http : https;

    const attempt = (u, times) => {
      const req = lib.request(
        u,
        { method, headers, timeout },
        (res) => {
          absorbCookies(res.headers);
          const status = res.statusCode || 0;
          const loc = res.headers.location;

          if (status >= 300 && status < 400 && loc && times < redirects) {
            res.resume();
            let next;
            try {
              next = new URL(loc, u);
            } catch {
              return reject(new Error('重定向地址无效'));
            }
            return attempt(next, times + 1);
          }

          const chunks = [];
          let size = 0;
          let tooBig = false;
          res.on('data', (c) => {
            size += c.length;
            if (maxSize && size > maxSize) {
              tooBig = true;
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            if (tooBig) return reject(new Error('响应体过大'));
            resolve({
              status,
              headers: res.headers,
              body: Buffer.concat(chunks),
              finalUrl: u.href,
            });
          });
          res.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', (e) => {
        if (times > 0) reject(e);
        else reject(e);
      });
      if (body) req.write(body);
      req.end();
    };

    attempt(target, 0);
  });
}

/** 打开到远程的流式响应（用于代理转发 / 下载落盘），处理重定向链。 */
function openStream(url, opts = {}) {
  const {
    headers = {},
    timeout = 60000,
    redirects = 5,
    maxRedirectedHostsCheck = true,
  } = opts;
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error('无效的 URL'));
    }
    const lib = target.protocol === 'http:' ? http : https;

    const attempt = (u, times) => {
      if (!hostAllowed(u.host)) {
        return reject(new Error('目标域名不在白名单内'));
      }
      const req = lib.request(
        u,
        { headers, timeout },
        (res) => {
          absorbCookies(res.headers);
          const status = res.statusCode || 0;
          const loc = res.headers.location;
          if (status >= 300 && status < 400 && loc && times < redirects) {
            res.resume();
            let next;
            try {
              next = new URL(loc, u);
            } catch {
              return reject(new Error('重定向地址无效'));
            }
            return attempt(next, times + 1);
          }
          resolve({ req, res, status, finalUrl: u.href });
        }
      );
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      req.end();
    };

    attempt(target, 0);
  });
}

/** 视频直链可用性探测（Range: 0-1023，读一点就断开）。 */
async function probeUrl(url) {
  try {
    const { res, status } = await openStream(url, {
      headers: {
        ...baseHeaders(),
        Range: 'bytes=0-1023',
        Accept: '*/*',
      },
      timeout: 15000,
    });
    const ok = status === 200 || status === 206;
    res.destroy(); // 只探测，不消费
    return ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 分享链接解析
// ---------------------------------------------------------------------------

/** 从分享文本中提取抖音作品链接。 */
function extractDouyinUrl(text) {
  const candidates = String(text || '').match(/https?:\/\/[^\s"'<>，。；;【】（）()]+/gi) || [];
  const uniq = [...new Set(candidates)];
  if (!uniq.length) return null;

  const norm = (u) => u.trim().replace(/[),.;，。]+$/, '');
  // 优先级：短链 > /video|note/ 作品链 > 其他 douyin 域
  const short = uniq.find((u) => /v\.douyin\.com/i.test(u));
  if (short) return norm(short);
  const work = uniq.find((u) => /douyin\.com\/(video|note)\//i.test(u));
  if (work) return norm(work);
  const any = uniq.find((u) => /douyin\.com/i.test(u) || /iesdouyin\.com/i.test(u));
  return any ? norm(any) : null;
}

/** 跟随重定向，得到最终真实 URL。 */
async function resolveRealUrl(shareUrl) {
  const res = await request(shareUrl, {
    headers: baseHeaders(),
    timeout: 15000,
    redirects: 10,
    maxSize: 2 * 1024 * 1024,
  });
  return res.finalUrl;
}

/** 从真实 URL 中提取 aweme_id 与作品类型。 */
function extractContentId(finalUrl) {
  let u;
  try {
    u = new URL(finalUrl);
  } catch {
    return null;
  }
  const pathSegs = u.pathname.split('/').filter(Boolean);

  const findPathId = (seg) => {
    const idx = pathSegs.indexOf(seg);
    if (idx >= 0 && pathSegs[idx + 1] && /^\d{8,}$/.test(pathSegs[idx + 1])) {
      return pathSegs[idx + 1];
    }
    return null;
  };

  let id, type;
  if ((id = findPathId('note')) || (id = findPathId('video'))) {
    type = /note/.test(u.pathname) ? 'note' : 'video';
    return { id, type };
  }

  // 从 query 中找已知参数
  for (const key of ['modal_id', 'aweme_id', 'item_ids', 'note_id', 'video_id']) {
    if (u.searchParams.has(key)) {
      const v = u.searchParams.get(key);
      if (/^\d{8,}$/.test(v)) return { id: v, type: /note/.test(u.pathname) ? 'note' : 'video' };
    }
  }

  // 路径最后一段的 15 位以上数字（兜底）
  const m = u.pathname.match(/(\d{15,})(?:\/|$)/);
  if (m) return { id: m[1], type: /note/.test(u.pathname) ? 'note' : 'video' };

  return null;
}

/** 从分享页 HTML 中提取 window._ROUTER_DATA。 */
function extractRouterData(html) {
  const m = String(html).match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function isAweme(o) {
  return (
    o &&
    typeof o === 'object' &&
    !Array.isArray(o) &&
    (typeof o.aweme_id === 'string' ||
      Array.isArray(o.images) ||
      (o.video && typeof o.video === 'object'))
  );
}

/** 深度遍历 loaderData，找到第一个真正的作品 item。 */
function findFirstAweme(node, depth = 0) {
  if (!node || depth > 10) return null;
  if (Array.isArray(node)) {
    for (const x of node) {
      const r = findFirstAweme(x, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node !== 'object') return null;

  if (Array.isArray(node.item_list)) {
    for (const it of node.item_list) {
      if (isAweme(it)) return it;
    }
  }
  for (const v of Object.values(node)) {
    const r = findFirstAweme(v, depth + 1);
    if (r) return r;
  }
  return null;
}

/** 从一张图中挑选最清晰的**无水印**原图 URL。
 *
 * 抖音图文作品的图片在 CDN 上有两类签名地址：
 *  - url_list           ：App 内「展示/浏览」用原图 → 干净、无水印（首选）
 *  - download_url_list  ：App 点「保存图片/分享」导出用 → 底部被烙上
 *                         “抖音号：xxx”水印（刻意做成水印版，仅作兜底）
 * 因此必须优先 url_list，才能下载到无水印原图。
 * 同一来源内再按 jpeg/png > webp 优先，选更高清的版本。
 */
function pickImageUrl(imgObj) {
  const groups = [];
  if (Array.isArray(imgObj.url_list) && imgObj.url_list.length) {
    groups.push(imgObj.url_list);
  }
  if (Array.isArray(imgObj.download_url_list) && imgObj.download_url_list.length) {
    groups.push(imgObj.download_url_list);
  }
  const disp = imgObj.display_image || imgObj.displayImage;
  if (disp && Array.isArray(disp.url_list) && disp.url_list.length) {
    groups.push(disp.url_list);
  }
  if (!groups.length) return null;

  for (const group of groups) {
    const urls = group.map((s) => String(s)).filter((s) => /^https?:/i.test(s));
    if (!urls.length) continue;
    // 1) jpeg/jpg（原图常见格式）
    const jpg = urls.find((u) => /\.jpe?g(?:\?|$)/i.test(u));
    if (jpg) return jpg;
    // 2) png
    const png = urls.find((u) => /\.png(?:\?|$)/i.test(u));
    if (png) return png;
    // 3) 不带尺寸/格式变换参数（~tplv / q75 / 640w 等）的地址更接近原图
    const raw = urls.find((u) => !/~tplv|~\d+w|\d+w\.webp|q75|q50/i.test(u));
    if (raw) return raw;
    // 4) 兜底取第一个
    return urls[0];
  }
  return null;
}

function urlExt(u) {
  const m = String(u).match(/\.(jpe?g|png|webp|gif|mp4|mov)(?:\?|$)/i);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpeg') : 'jpg';
}

/** 解析单个作品详情（aweme item），产出下载清单。 */
function parseAweme(item) {
  const desc = (item.desc || '抖音作品').slice(0, 80);
  const author = (item.author && (item.author.nickname || item.author.unique_id)) || '未知作者';
  const awemeId = item.aweme_id ? String(item.aweme_id) : '';

  // ---------- 图文 ----------
  if (Array.isArray(item.images) && item.images.length) {
    const items = [];
    for (let i = 0; i < item.images.length; i++) {
      const url = pickImageUrl(item.images[i]);
      if (!url) continue;
      const ext = urlExt(url);
      items.push({
        kind: 'image',
        file: `图片${String(i + 1).padStart(2, '0')}.${ext}`,
        urls: [url],
      });
    }
    if (items.length) {
      return { type: 'images', awemeId, desc, author, items };
    }
    return null;
  }

  // ---------- 视频 ----------
  const video = item.video || {};
  const playAddr = video.play_addr || {};
  const uri = playAddr.uri;
  const rawUrlList = (playAddr.url_list || []).map((s) => String(s));

  const candidates = [];
  const seen = new Set();
  const addCandidate = (u) => {
    if (!seen.has(u)) {
      seen.add(u);
      candidates.push(u);
    }
  };
  // 无水印：playwm -> play；本身不含 playwm 的地址视为无水印直链
  for (const u of rawUrlList) {
    if (/playwm/i.test(u)) addCandidate(u.replace(/playwm/i, 'play'));
    else addCandidate(u);
  }
  // 无水印：由 video_id 构造（belingud 方案）
  if (uri) {
    addCandidate(`https://www.douyin.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}`);
    addCandidate(
      `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=1080p&line=0`
    );
  }

  const uniqueCandidates = [...new Set(candidates)].filter((u) => hostAllowed(new URL(u).host));
  if (!uniqueCandidates.length) return null;

  const videoFile = sanitizeName(`${desc.slice(0, 30)}_${awemeId || Date.now()}.mp4`, `douyin_${awemeId || Date.now()}.mp4`);
  return {
    type: 'video',
    awemeId,
    desc,
    author,
    duration: video.duration || 0,
    items: [{ kind: 'video', file: videoFile, urls: uniqueCandidates }],
  };
}

/** 探测并定序候选直链：把第一个可用的无水印地址放最前。 */
async function settleMediaUrls(item) {
  const urls = item.urls;
  if (!urls || urls.length <= 1) return urls || [];
  const okFirst = [];
  const rest = [];
  // 前 3 个候选并发探测，缩短等待
  const toProbe = urls.slice(0, 3);
  const results = await Promise.all(toProbe.map((u) => probeUrl(u).then((ok) => ({ u, ok }))));
  for (const { u, ok } of results) {
    if (ok) okFirst.push(u);
    else rest.push(u);
  }
  return [...okFirst, ...rest, ...urls.slice(3)];
}

/** 主解析流程。 */
async function parseShareText(text) {
  const shareUrl = extractDouyinUrl(text);
  if (!shareUrl) {
    const err = new Error('未在文本中找到抖音链接');
    err.code = 'NO_URL';
    throw err;
  }

  let finalUrl;
  try {
    finalUrl = await resolveRealUrl(shareUrl);
  } catch (e) {
    const err = new Error('短链跳转失败：' + (e && e.message ? e.message : '网络异常'));
    err.code = 'RESOLVE';
    throw err;
  }

  const meta = extractContentId(finalUrl);
  if (!meta) {
    const err = new Error('未能从链接中解析出作品 ID');
    err.code = 'NO_ID';
    throw err;
  }

  const pagesToTry = [
    `https://www.iesdouyin.com/share/${meta.type}/${meta.id}/`,
    `https://www.iesdouyin.com/share/video/${meta.id}/`,
    `https://www.iesdouyin.com/share/note/${meta.id}/`,
  ];
  // 去重
  const uniqPages = [...new Set(pagesToTry)];

  let aweme = null;
  for (const page of uniqPages) {
    try {
      const res = await request(page, { headers: baseHeaders(), timeout: 20000, maxSize: 6 * 1024 * 1024 });
      if (res.status !== 200) continue;
      const html = res.body.toString('utf8');
      const router = extractRouterData(html);
      if (router) {
        aweme = findFirstAweme(router);
        if (aweme) break;
      }
    } catch {
      /* 尝试下一个页面 */
    }
  }

  // 分享页失败 → 尝试 web detail API（2026 起该接口常需 ttwid cookie）
  if (!aweme) {
    aweme = await fetchDetailApi(meta.id);
  }

  if (!aweme) {
    const err = new Error(
      '解析失败：作品可能已删除 / 私密 / 不可见（地区限制），或抖音接口有调整。请换一个公开作品试试。'
    );
    err.code = 'NO_DATA';
    throw err;
  }

  const parsed = parseAweme(aweme);
  if (!parsed || !parsed.items.length) {
    const err = new Error('未能提取到可下载的无水印资源（可能是纯音乐/直播类页面）。');
    err.code = 'NO_MEDIA';
    throw err;
  }

  // 对每个媒体项，把可用的无水印候选排到前面
  for (const it of parsed.items) {
    it.urls = await settleMediaUrls(it);
  }
  parsed.items = parsed.items.filter((it) => it.urls.length);

  if (!parsed.items.length) {
    const err = new Error('所有候选直链均不可用，请稍后重试。');
    err.code = 'NO_MEDIA';
    throw err;
  }

  return parsed;
}

/** web detail API 回退（获取 ttwid 后请求 aweme/detail）。 */
async function fetchDetailApi(awemeId) {
  // 1) 确保有 ttwid
  if (!cookieJar.has('ttwid')) {
    try {
      await obtainTtwid();
    } catch {
      /* 拿不到也尝试裸请求一次 */
    }
  }
  const apiUrl =
    `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${encodeURIComponent(awemeId)}` +
    `&device_platform=webapp&aid=6383&channel=channel_pc_web`;
  try {
    const res = await request(apiUrl, {
      headers: {
        ...baseHeaders(),
        Referer: `https://www.douyin.com/video/${awemeId}`,
        Accept: 'application/json, text/plain, */*',
      },
      timeout: 20000,
      maxSize: 6 * 1024 * 1024,
    });
    if (res.status === 200) {
      let data;
      try {
        data = JSON.parse(res.body.toString('utf8'));
      } catch {
        return null;
      }
      if (data && data.aweme_detail) return data.aweme_detail;
    }
  } catch {
    /* 忽略，返回 null */
  }
  return null;
}

/** 通过 ttwith/bytedance 注册接口获取 ttwid cookie。 */
async function obtainTtwid() {
  const res = await request('https://ttwid.bytedance.com/ttwid/union/register/', {
    method: 'POST',
    headers: {
      'User-Agent': MOBILE_UA,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Origin: 'https://www.ixigua.com',
      Referer: 'https://www.ixigua.com/',
    },
    body: JSON.stringify({
      region: 'cn',
      aid: 1768,
      needFid: false,
      service: 'www.ixigua.com',
      migrate_info: {},
      cbUrlProtocol: 'https',
      union: true,
    }),
    timeout: 15000,
    maxSize: 2 * 1024 * 1024,
  });
  if (res.status !== 200) throw new Error('ttwid 注册失败');
  let data;
  try {
    data = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new Error('ttwid 响应解析失败');
  }
  const redirectUrl = data.redirect_url || data.redirectUrl;
  if (!redirectUrl) throw new Error('ttwid 无回调地址');
  // 访问回调拿到 set-cookie: ttwid=...
  await request(redirectUrl, { headers: { 'User-Agent': MOBILE_UA }, timeout: 15000, maxSize: 1024 * 1024 });
  if (!cookieJar.has('ttwid')) throw new Error('未获得 ttwid');
}

// ---------------------------------------------------------------------------
// 解析结果缓存（token -> result），前端据此下载，避免暴露任意 URL/SSRF
// ---------------------------------------------------------------------------
const parseCache = new Map(); // token -> { exp, result }
const CACHE_TTL = 10 * 60 * 1000;

function storeParse(result) {
  if (parseCache.size > 200) parseCache.clear();
  const token = crypto.randomBytes(8).toString('hex');
  parseCache.set(token, { exp: Date.now() + CACHE_TTL, result });
  return token;
}

function getParse(token) {
  const hit = parseCache.get(token);
  if (!hit) return null;
  if (Date.now() > hit.exp) {
    parseCache.delete(token);
    return null;
  }
  return hit.result;
}

// ---------------------------------------------------------------------------
// ZIP 打包（STORE 模式，无压缩，内存友好：先落盘再组包）
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, prev = 0) {
  let c = ~prev >>> 0;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (~c) >>> 0;
}

function writeU32(buf, off, v) {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >>> 8) & 0xff;
  buf[off + 2] = (v >>> 16) & 0xff;
  buf[off + 3] = (v >>> 24) & 0xff;
}

const DOS_DATE = ((2024 - 1980) << 9) | (1 << 5) | 1; // 2024-01-01
const DOS_TIME = 0;

/** 下载单个文件到临时路径，返回 { file, size, crc, name } */
async function spoolFile(item, itemIndex, tmpDir) {
  const url = item.urls[0];
  const ext = item.kind === 'image' ? urlExt(url) : 'mp4';
  const safeName = sanitizeName(item.file || `${itemIndex + 1}.${ext}`, `${itemIndex + 1}.${ext}`);
  const tmpFile = path.join(tmpDir, `dl_${itemIndex}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);

  const { res, status } = await openStream(url, {
    headers: {
      ...baseHeaders(),
      Range: 'bytes=0-', // 允许断点续传语义
      Accept: '*/*',
    },
    timeout: 120000,
  });
  if (status !== 200 && status !== 206) {
    res.destroy();
    const e = new Error(`下载失败(HTTP ${status})：${safeName}`);
    e.code = 'DL_FAIL';
    throw e;
  }

  const ws = fs.createWriteStream(tmpFile);
  let crc = 0;
  let size = 0;
  const MAX_FILE = 200 * 1024 * 1024;

  await new Promise((resolvePromise, rejectPromise) => {
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_FILE) {
        res.destroy();
        ws.destroy();
        rejectPromise(new Error(`文件过大(超过 200MB)：${safeName}`));
        return;
      }
      crc = crc32(chunk, crc);
    });
    res.on('error', rejectPromise);
    ws.on('error', rejectPromise);
    ws.on('close', () => {
      if (!ws.destroyed || size <= MAX_FILE) {
        resolvePromise();
      }
    });
    res.pipe(ws);
  });

  return { file: tmpFile, size, crc: crc >>> 0, name: safeName };
}

function sanitizeName(name, fallback) {
  let n = String(name)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!n) n = fallback;
  // 保证有扩展名
  if (!/\.[a-z0-9]{2,5}$/i.test(n)) n += fallback.replace(/^.*?\./, '.');
  return n;
}

/** 逐文件生成 STORE zip 到输出流。 */
async function buildZip(items, outRes, zipBaseName) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dyzip-'));
  const spooled = [];
  try {
    // 1) 下载到临时文件（并发 3）
    let cursor = 0;
    async function worker() {
      while (cursor < items.length) {
        const idx = cursor++;
        try {
          spooled.push(await spoolFile(items[idx], idx, tmpDir));
        } catch (e) {
          spooled.push({ error: e.message || '下载失败' });
        }
      }
    }
    await Promise.all([worker(), worker(), worker()]);

    const files = spooled.filter((s) => s.file);
    if (!files.length) {
      outRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      outRes.end(JSON.stringify({ ok: false, error: '所有文件下载失败，无法打包' }));
      return;
    }

    outRes.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': disposition(zipBaseName + '.zip'),
      'Cache-Control': 'no-store',
    });

    const nameBuf = (name) => Buffer.from(String(name), 'utf8');
    const entries = [];
    let offset = 0;

    const header = Buffer.alloc(30);
    const central = Buffer.alloc(46);

    // 写本地文件头 + 数据
    for (const f of files) {
      const nb = nameBuf(f.name);
      const fileName = `douyin/${f.name}`; // 包内路径
      const fnb = nameBuf(fileName);

      header.fill(0);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4); // version needed
      header.writeUInt16LE(0x0800, 6); // UTF-8 flag
      header.writeUInt16LE(0, 8); // method: store
      header.writeUInt16LE(DOS_TIME, 10);
      header.writeUInt16LE(DOS_DATE, 12);
      header.writeUInt32LE(f.crc, 14);
      header.writeUInt32LE(f.size, 18);
      header.writeUInt32LE(f.size, 22);
      header.writeUInt16LE(fnb.length, 26);
      header.writeUInt16LE(0, 28);

      outRes.write(header);
      outRes.write(fnb);
      await new Promise((res2, rej2) => {
        const rs = fs.createReadStream(f.file);
        rs.on('error', rej2);
        rs.pipe(outRes, { end: false });
        rs.on('end', res2);
      });

      entries.push({ fileName, fnb, crc: f.crc, size: f.size, offset });
      offset += header.length + fnb.length + f.size;
    }

    // 中央目录
    const centralStart = offset;
    for (const e of entries) {
      central.fill(0);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0x0800, 8);
      central.writeUInt16LE(0, 10);
      central.writeUInt16LE(DOS_TIME, 12);
      central.writeUInt16LE(DOS_DATE, 14);
      central.writeUInt32LE(e.crc, 16);
      central.writeUInt32LE(e.size, 20);
      central.writeUInt32LE(e.size, 24);
      central.writeUInt16LE(e.fnb.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(0, 38);
      central.writeUInt32LE(e.offset, 42);
      outRes.write(central);
      outRes.write(e.fnb);
    }
    const centralSize = entries.reduce((a, e) => a + central.length + e.fnb.length, 0);
    const centralEnd = centralStart + centralSize;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralStart, 16);
    eocd.writeUInt16LE(0, 20);
    outRes.end(eocd);

    const failed = spooled.filter((s) => s.error).length;
    console.log(
      `[zip] ${zipBaseName} -> ${files.length} 个文件打包完成` + (failed ? `，${failed} 个失败` : '')
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function disposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(String(name))}`;
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;

  try {
    // ---------------- 解析接口 ----------------
    if (p === '/api/parse' && req.method === 'POST') {
      const raw = await readBody(req);
      let text = '';
      try {
        text = JSON.parse(raw.toString('utf8') || '{}').text || '';
      } catch {
        return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      }
      if (!text.trim()) return sendJson(res, 400, { ok: false, error: '请粘贴抖音分享链接或分享文本' });

      let parsed;
      try {
        parsed = await parseShareText(text);
      } catch (e) {
        const codeMap = {
          NO_URL: 400,
          RESOLVE: 502,
          NO_ID: 422,
          NO_DATA: 404,
          NO_MEDIA: 502,
        };
        return sendJson(res, codeMap[e && e.code] || 500, {
          ok: false,
          error: (e && e.message) || '解析失败，请稍后重试',
        });
      }
      const token = storeParse(parsed);
      return sendJson(res, 200, {
        ok: true,
        token,
        aweme_id: parsed.awemeId,
        type: parsed.type,
        desc: parsed.desc,
        author: parsed.author,
        duration: parsed.duration || 0,
        count: parsed.items.length,
        items: parsed.items.map((it, i) => ({ i, kind: it.kind, file: it.file })),
      });

      // ---------------- 媒体代理（查看/下载） ----------------
    } else if (p === '/api/media') {
      const token = u.searchParams.get('t');
      const idx = Number(u.searchParams.get('i') || '0');
      const dl = u.searchParams.get('dl') === '1';
      const result = token && getParse(token);
      if (!result) return sendJson(res, 410, { ok: false, error: '解析结果已过期，请重新解析' });
      const item = result.items[idx];
      if (!item) return sendJson(res, 400, { ok: false, error: '资源不存在' });

      const url = item.urls[0];
      let remote;
      try {
        remote = await openStream(url, {
          headers: {
            ...baseHeaders(),
            Accept: '*/*',
            ...(req.headers.range ? { Range: req.headers.range } : {}),
          },
          timeout: 60000,
        });
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: '回源失败：' + (e.message || '网络异常') });
      }

      const { res: remoteRes, status } = remote;
      if (status !== 200 && status !== 206) {
        remoteRes.destroy();
        return sendJson(res, 502, {
          ok: false,
          error: `CDN 返回 ${status}，可能被限流，请稍后重试或重新解析`,
        });
      }

      const outHeaders = {
        'Content-Type':
          remoteRes.headers['content-type'] || (item.kind === 'image' ? 'image/jpeg' : 'video/mp4'),
        'Cache-Control': 'no-store',
      };
      if (remoteRes.headers['content-length']) outHeaders['Content-Length'] = remoteRes.headers['content-length'];
      if (remoteRes.headers['accept-ranges']) outHeaders['Accept-Ranges'] = remoteRes.headers['accept-ranges'];
      if (remoteRes.headers['content-range']) outHeaders['Content-Range'] = remoteRes.headers['content-range'];
      if (dl) outHeaders['Content-Disposition'] = disposition(item.file || 'download');
      res.writeHead(status, outHeaders);
      remoteRes.pipe(res);
      return;

      // ---------------- ZIP 打包 ----------------
    } else if (p === '/api/zip' && req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw.toString('utf8') || '{}');
      } catch {
        return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      }
      const token = body.t;
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isFinite(n)) : [];
      const result = token && getParse(token);
      if (!result) return sendJson(res, 410, { ok: false, error: '解析结果已过期，请重新解析' });
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '没有可打包的资源' });

      const items = ids.map((i) => result.items[i]).filter(Boolean);
      if (!items.length) return sendJson(res, 400, { ok: false, error: '没有可打包的资源' });

      const zipBase = `douyin_${result.awemeId || 'download'}`;
      // 响应头由 buildZip 在确认至少一个文件下载成功后写入，
      // 避免“先 200 后失败改发 502”导致 ERR_HTTP_HEADERS_SENT
      await buildZip(items, res, zipBase);
      return;

      // ---------------- 静态页面 ----------------
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      let filePath = p === '/' ? '/index.html' : p;
      const safePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
      const full = path.join(PUBLIC_DIR, safePath);
      if (!full.startsWith(PUBLIC_DIR)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      const stat = fs.statSync(full);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(full).pipe(res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (e) {
    const msg = (e && e.message) || '服务器内部错误';
    console.error('[error]', msg, e && e.stack ? e.stack.split('\n')[1] : '');
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: msg });
    } else {
      res.end();
    }
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log('==============================================');
    console.log('  抖音无水印下载助手已启动');
    console.log(`  请在浏览器打开: http://localhost:${PORT}`);
    console.log('  按 Ctrl+C 停止服务');
    console.log('==============================================');
  });
}

// 导出内部函数供单元测试使用（npm test / scripts 自测）
module.exports = {
  extractDouyinUrl,
  extractContentId,
  extractRouterData,
  findFirstAweme,
  pickImageUrl,
  urlExt,
  parseAweme,
  sanitizeName,
  crc32,
  hostAllowed,
  parseCache,
};
