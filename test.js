'use strict';
/**
 * 内部函数单元测试（不依赖网络）。
 * 运行：node test.js
 */
const assert = require('node:assert');
const srv = require('./server.js');

let passed = 0;
function t(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✔ ' + name);
  } catch (e) {
    console.error('  ✘ ' + name + ' -> ' + e.message);
    process.exitCode = 1;
  }
}

console.log('== extractDouyinUrl ==');
t('整段分享文本中提取短链', () => {
  const text =
    '8.88 abc 复制打开抖音，看看【测试的作品】 https://v.douyin.com/iR2xYzAb/ 复制此链接，打开Dou音搜索，直接观看视频！';
  assert.strictEqual(srv.extractDouyinUrl(text), 'https://v.douyin.com/iR2xYzAb/');
});
t('直接长链接', () => {
  assert.strictEqual(
    srv.extractDouyinUrl('来看看 https://www.douyin.com/video/7597000314998344994?previous_page=1 这个'),
    'https://www.douyin.com/video/7597000314998344994?previous_page=1'
  );
});
t('无链接返回 null', () => {
  assert.strictEqual(srv.extractDouyinUrl('hello world 没有链接'), null);
});

console.log('== extractContentId ==');
t('/video/ 路径', () => {
  const r = srv.extractContentId('https://www.iesdouyin.com/share/video/7597000314998344994/?region=CN&mid=1');
  assert.deepStrictEqual(r, { id: '7597000314998344994', type: 'video' });
});
t('/note/ 路径', () => {
  const r = srv.extractContentId('https://www.douyin.com/note/7400123456789012345?enter_from=share');
  assert.deepStrictEqual(r, { id: '7400123456789012345', type: 'note' });
});
t('modal_id query 参数', () => {
  const r = srv.extractContentId('https://www.douyin.com/jingxuan?modal_id=7655645985318085322');
  assert.deepStrictEqual(r, { id: '7655645985318085322', type: 'video' });
});
t('兜底 15+ 位数字', () => {
  const r = srv.extractContentId('https://v.douyin.com/xxxx/redirected/7597000314998344994/');
  assert.strictEqual(r.id, '7597000314998344994');
});

console.log('== extractRouterData / findFirstAweme ==');
t('提取 _ROUTER_DATA 并找到 item', () => {
  const item = { aweme_id: '123', desc: 'x', author: {}, video: { play_addr: {} } };
  const html =
    '<html><body><script>window._ROUTER_DATA = ' +
    JSON.stringify({ loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [item] } } } }) +
    ';</script></body></html>';
  const data = srv.extractRouterData(html);
  assert.ok(data);
  const found = srv.findFirstAweme(data);
  assert.strictEqual(found.aweme_id, '123');
});

console.log('== parseAweme: 图文 ==');
t('图文：url_list(无水印) 优先于 download_url_list(水印版)', () => {
  const item = {
    aweme_id: '7400123456789012345',
    desc: '一组夏日照 🏖 / 测试',
    author: { nickname: '摄影师小王' },
    images: [
      {
        // 注意：url_list 是 App 展示原图（无水印），download_url_list 是保存导出版（带水印）
        url_list: [
          'https://p3-sign.douyinpic.com/tos-cn-i-0813/aaa~tplv-dy-aweme-images:q75.webp?x-expires=1&x-signature=a',
        ],
        download_url_list: [
          'https://p3-sign.douyinpic.com/tos-cn-i-0813/aaa~tplv-dy-aweme-images:q75.jpeg?x-expires=1&x-signature=b',
        ],
      },
      {
        url_list: [
          'https://p3-sign.douyinpic.com/tos-cn-i-0813/bbb~tplv-dy-aweme-images:q75.webp?x-expires=1&x-signature=c',
          'https://p3-sign.douyinpic.com/tos-cn-i-0813/bbb~tplv-dy-aweme-images:q75.jpeg?x-expires=1&x-signature=d',
        ],
      },
      { url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-0813/ccc~noop.webp?x-expires=1&x-signature=e'] },
    ],
  };
  const r = srv.parseAweme(item);
  assert.strictEqual(r.type, 'images');
  assert.strictEqual(r.items.length, 3);
  // 第1张：url_list 有候选即优先（无水印），不应落到 download_url_list 的 jpeg
  assert.ok(r.items[0].urls[0].includes('.webp'), '应优先 url_list(无水印)');
  assert.ok(!r.items[0].urls[0].includes('signature=b'), '不应采用 download_url_list(水印版)');
  // 第2张：url_list 内部应优先 jpeg
  assert.ok(r.items[1].urls[0].includes('.jpeg'), 'url_list 内应优先 jpeg');
  // 第3张：无 jpeg 时取 webp
  assert.ok(r.items[2].urls[0].includes('.webp'));
  assert.ok(/图片0[123]\.(jpe?g|webp)$/.test(r.items[0].file));
});

console.log('== parseAweme: 视频 ==');
t('视频：playwm 替换为 play 并生成 uri 直链', () => {
  const item = {
    aweme_id: '7597000314998344994',
    desc: '宝马M2 测试/视频',
    author: { nickname: '极速车报' },
    video: {
      play_addr: {
        uri: 'v0200fg10000abcdef',
        url_list: [
          'https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v0200fg10000abcdef&ratio=720p&line=0',
          'https://www.douyin.com/aweme/v1/play/?video_id=v0200fg10000abcdef',
        ],
      },
    },
  };
  const r = srv.parseAweme(item);
  assert.strictEqual(r.type, 'video');
  assert.strictEqual(r.items.length, 1);
  const joined = r.items[0].urls.join(' ');
  assert.ok(!/playwm/.test(joined), '不应出现 playwm 水印地址');
  assert.ok(joined.includes('/play/?video_id=v0200fg10000abcdef'));
  assert.ok(r.items[0].file.endsWith('.mp4'));
});

console.log('== pickImageUrl ==');
t('jpeg 优先于 webp', () => {
  const url = srv.pickImageUrl({
    url_list: [
      'https://p3-sign.douyinpic.com/tos-cn-i-1/x.webp?x-expires=1&s=1',
      'https://p3-sign.douyinpic.com/tos-cn-i-1/x.jpeg?x-expires=1&s=2',
    ],
  });
  assert.ok(url.includes('.jpeg'));
});

console.log('== 其他工具 ==');
t('crc32 校验值 (123456789)', () => {
  assert.strictEqual(srv.crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);
});
t('sanitizeName 清理非法字符', () => {
  const n = srv.sanitizeName('a/b\\c:d*e?f"g<h>i|j\tk 中文.mp4', 'fallback.mp4');
  assert.ok(!/[\\/:*?"<>|\t]/.test(n));
  assert.ok(n.endsWith('.mp4'));
});
t('hostAllowed 白名单', () => {
  assert.ok(srv.hostAllowed('aweme.snssdk.com'));
  assert.ok(srv.hostAllowed('p3-sign.douyinpic.com'));
  assert.ok(srv.hostAllowed('www.douyin.com'));
  assert.ok(!srv.hostAllowed('evil.example.com'));
});

console.log(`\n通过 ${passed} 项测试。`);
if (process.exitCode) {
  console.log('存在失败项！');
  process.exit(1);
}
