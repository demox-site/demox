'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const AdmZip = require('adm-zip');
const zlib = require('zlib');

const {
  EXECUTABLE_SUFFIXES,
  EXECUTABLE_FILE_CODE,
  NESTED_ZIP_CODE,
  NESTED_ZIP_LIMITS,
  executableSuffix,
  findExecutableFile,
  findExecutableZipEntry,
  executableArchiveReject,
  executableRejectMessage,
  summarizeExecutableKeys
} = require('./executable-files.js');
const inventory = require('../../../scripts/inventory-executable-sites.cjs');

const ROOT = path.join(__dirname, '../../..');
const FIXTURE = path.join(ROOT, 'scripts/fixtures/executable-site-keys.json');

test('website-api inlines the executable matcher (functions push only ships index.js)', () => {
  const mod = fs.readFileSync(path.join(__dirname, 'executable-files.js'), 'utf8');
  const index = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const body = mod.slice(mod.indexOf('const EXECUTABLE_SUFFIXES'), mod.indexOf('module.exports')).trim();
  assert.ok(body.includes('function summarizeExecutableKeys'));
  assert.ok(index.includes(body), 'index.js must inline executable-files.js verbatim');
  assert.equal(index.includes("require('./shared/executable-files.js')"), false);
});

test('suffix match is case-insensitive and ignores lookalikes', () => {
  assert.deepEqual(EXECUTABLE_SUFFIXES, ['.exe', '.msi', '.dmg', '.apk', '.bat', '.ps1']);
  assert.equal(EXECUTABLE_FILE_CODE, 'EXECUTABLE_FILE_REJECTED');
  for (const suffix of EXECUTABLE_SUFFIXES) {
    assert.equal(executableSuffix(`bin/Setup${suffix.toUpperCase()}`), suffix);
    assert.equal(executableSuffix(`setup${suffix}.`), suffix);
    assert.equal(executableSuffix(`setup${suffix} `), suffix);
  }
  assert.equal(executableSuffix('app.js'), '');
  assert.equal(executableSuffix('file.exe.txt'), '');
  assert.equal(executableSuffix('run.BAT.bak'), '');
  assert.equal(executableSuffix('payload.exe.zip'), '');
  assert.equal(executableSuffix('sites/u/SITE/app.exe/index.html'), '');
  assert.equal(executableSuffix('setup．exe'), '.exe');
  assert.equal(executableSuffix('dir/file.exe%00.txt'), '.exe');
  assert.equal(executableSuffix('report%2Epdf'), '');
});

test('zip members are rejected with a short Chinese reason and a GitHub Releases hint', () => {
  const outer = findExecutableFile('Setup.EXE');
  assert.equal(outer.inArchive, false);
  assert.match(executableRejectMessage(outer), /发布失败：Setup\.EXE 是可执行文件（\.exe）/);
  assert.match(executableRejectMessage(outer), /GitHub Releases/);
  assert.match(executableRejectMessage(outer), /外部下载链接/);

  const packed = findExecutableZipEntry([
    { entryName: 'index.html', isDirectory: false },
    { entryName: 'tools.exe/', isDirectory: true },
    { entryName: '__MACOSX/._app.exe', isDirectory: false },
    { entryName: 'payload/setup.msi', isDirectory: false }
  ]);
  assert.equal(packed.fileName, '__MACOSX/._app.exe');
  assert.equal(packed.inArchive, true);
  assert.match(executableRejectMessage(packed), /压缩包内的 __MACOSX\/\._app\.exe/);

  assert.equal(findExecutableZipEntry([
    { entryName: 'index.html', isDirectory: false },
    { entryName: 'app.js', isDirectory: false },
    { entryName: 'tools.exe/', isDirectory: true }
  ]), null);
  assert.equal(findExecutableFile('dist.zip'), null);
});

function zipBuffer(files) {
  const zip = new AdmZip();
  for (const [name, data] of files) {
    zip.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }
  return zip.toBuffer();
}

function parsedEntries(files) {
  return new AdmZip(zipBuffer(files)).getEntries();
}

function assertNoServerPath(value) {
  const text = String(value || '');
  assert.equal(text.includes('/agent'), false);
  assert.equal(text.includes('/tmp'), false);
  assert.equal(text.includes('node_modules'), false);
  assert.equal(text.includes('scf-code'), false);
}

test('nested zip executables are rejected with a relative archive path', () => {
  assert.equal(NESTED_ZIP_CODE, 'NESTED_ZIP_REJECTED');
  assert.deepEqual(NESTED_ZIP_LIMITS, {
    maxDepth: 3,
    maxEntries: 8000,
    maxArchiveBytes: 64 * 1024 * 1024,
    maxTotalBytes: 96 * 1024 * 1024
  });

  const oneLevel = findExecutableZipEntry(parsedEntries([
    ['index.html', '<!doctype html><title>ok</title>'],
    ['vendor/libs.ZIP', zipBuffer([['bin/Setup.EXE', 'MZ']])]
  ]));
  assert.equal(oneLevel.fileName, 'vendor/libs.ZIP/bin/Setup.EXE');
  assert.equal(oneLevel.suffix, '.exe');
  assert.equal(oneLevel.inArchive, true);
  const oneReject = executableArchiveReject(oneLevel);
  assert.equal(oneReject.code, 'EXECUTABLE_FILE_REJECTED');
  assert.match(oneReject.message, /压缩包内的 vendor\/libs\.ZIP\/bin\/Setup\.EXE/);
  assert.match(oneReject.message, /可执行文件（\.exe）/);
  assert.match(oneReject.message, /GitHub Releases/);
  assertNoServerPath(oneReject.message);
  assertNoServerPath(oneReject.fileName);

  let deep = zipBuffer([['payload/app.APK', 'apk']]);
  deep = zipBuffer([['c.zip', deep]]);
  deep = zipBuffer([['b.zip', deep]]);
  const multi = findExecutableZipEntry(parsedEntries([
    ['index.html', '<!doctype html>'],
    ['a.ZIP', deep]
  ]));
  assert.equal(multi.suffix, '.apk');
  assert.equal(multi.fileName, 'a.ZIP/b.zip/c.zip/payload/app.APK');
  assert.match(executableRejectMessage(multi), /压缩包内的 a\.ZIP\/b\.zip\/c\.zip\/payload\/app\.APK/);

  const hiddenExt = findExecutableZipEntry(parsedEntries([
    ['payload.exe.zip', zipBuffer([['setup.msi', 'msi']])]
  ]));
  assert.equal(hiddenExt.fileName, 'payload.exe.zip/setup.msi');
  assert.equal(hiddenExt.suffix, '.msi');
});

test('a nested zip of ordinary site files is allowed, and .7z is not opened', () => {
  const allowed = findExecutableZipEntry(parsedEntries([
    ['index.html', '<!doctype html><title>ok</title>'],
    ['assets/pkg.zip', zipBuffer([
      ['index.html', '<!doctype html>'],
      ['app.js', 'console.log(1)'],
      ['data.json', '{"ok":true}'],
      ['logo.png', 'png']
    ])],
    ['vendor/lib.zip.', zipBuffer([['readme.txt', 'hi']])],
    ['tools.zip/', '']
  ]));
  assert.equal(allowed, null);

  const seven = findExecutableZipEntry([
    { entryName: 'index.html', isDirectory: false, getData: () => Buffer.from('ok') },
    {
      entryName: 'downloads/setup.7z',
      isDirectory: false,
      header: { size: 4, method: 0, encrypted: false },
      getCompressedData() { throw new Error('opened 7z'); },
      getData() { throw new Error('opened 7z'); }
    }
  ]);
  assert.equal(seven, null);
});

test('corrupt, encrypted, too deep, and oversized nested zips reject without inflating past the cap', () => {
  const corrupt = findExecutableZipEntry(parsedEntries([
    ['index.html', '<!doctype html>'],
    ['vendor/bad.zip', 'this is not a zip']
  ]));
  assert.equal(corrupt.code, NESTED_ZIP_CODE);
  assert.equal(corrupt.reason, 'corrupt');
  assert.match(corrupt.message, /vendor\/bad\.zip/);
  assert.match(corrupt.message, /损坏或不是有效的 ZIP/);
  assertNoServerPath(corrupt.message);

  let encryptedReads = 0;
  const encrypted = findExecutableZipEntry([{
    entryName: 'secret.ZIP',
    isDirectory: false,
    header: { size: 20, method: 0, encrypted: true, flags: 1 },
    getCompressedData() { encryptedReads += 1; return Buffer.from('cipher'); },
    getData() { throw new Error('should not decrypt'); }
  }]);
  assert.equal(encrypted.reason, 'encrypted');
  assert.equal(encryptedReads, 0);
  assert.match(encrypted.message, /secret\.ZIP/);
  assert.match(encrypted.message, /已加密/);

  const unsupported = findExecutableZipEntry([{
    entryName: 'odd.zip',
    isDirectory: false,
    header: { size: 4, method: 12, encrypted: false },
    getCompressedData() { throw new Error('should not read unsupported'); }
  }]);
  assert.equal(unsupported.reason, 'unsupported');

  let deep = zipBuffer([['bin/app.exe', 'MZ']]);
  deep = zipBuffer([['d.zip', deep]]);
  deep = zipBuffer([['c.zip', deep]]);
  deep = zipBuffer([['b.zip', deep]]);
  const tooDeep = findExecutableZipEntry(parsedEntries([['a.zip', deep]]));
  assert.equal(tooDeep.code, NESTED_ZIP_CODE);
  assert.equal(tooDeep.reason, 'depth');
  assert.match(tooDeep.message, /a\.zip\/b\.zip\/c\.zip\/d\.zip/);
  assert.match(tooDeep.message, /超过 3 层/);
  assertNoServerPath(tooDeep.fileName);

  const many = new AdmZip();
  for (let i = 0; i < 5; i += 1) many.addFile(`f${i}.html`, Buffer.from('x'));
  const tooMany = findExecutableZipEntry(parsedEntries([
    ['pack.zip', many.toBuffer()]
  ]), { maxEntries: 3 });
  assert.equal(tooMany.reason, 'entries');
  assert.match(tooMany.message, /超过 3 个/);

  const first = zipBuffer([['index.html', 'x'.repeat(80)]]);
  const second = zipBuffer([['app.js', 'y'.repeat(80)]]);
  const overTotal = findExecutableZipEntry(parsedEntries([
    ['a.zip', first],
    ['b.zip', second]
  ]), { maxArchiveBytes: 1024 * 1024, maxTotalBytes: first.length });
  assert.equal(overTotal.reason, 'bytes');
  assert.match(overTotal.message, /b\.zip/);

  let hugeReads = 0;
  const huge = findExecutableZipEntry([{
    entryName: 'vendor/huge.zip',
    isDirectory: false,
    header: { size: 0x7fffffff, method: 8, encrypted: false },
    getCompressedData() { hugeReads += 1; return Buffer.from([1]); },
    getData() { throw new Error('should not allocate'); }
  }]);
  assert.equal(huge.reason, 'bytes');
  assert.equal(hugeReads, 0);

  const bomb = zlib.deflateRawSync(Buffer.alloc(300000, 0));
  let bombReads = 0;
  const lied = findExecutableZipEntry([{
    entryName: 'vendor/bomb.zip',
    isDirectory: false,
    header: { size: 32, method: 8, encrypted: false, compressedSize: bomb.length },
    getCompressedData() { bombReads += 1; return bomb; },
    getData() { throw new Error('should not allocate the bomb'); }
  }], { maxArchiveBytes: 4096, maxTotalBytes: 4096 });
  assert.equal(lied.reason, 'bytes');
  assert.equal(bombReads, 1);
  assertNoServerPath(lied.message);

  const raised = findExecutableZipEntry(parsedEntries([['a.zip', deep]]), { maxDepth: 99 });
  assert.equal(raised.reason, 'depth');
});

test('macOS AppleDouble sidecars are skipped unless they are real zips', () => {
  const safe = findExecutableZipEntry(parsedEntries([
    ['index.html', '<!doctype html>'],
    ['libs.zip', zipBuffer([['app.js', 'console.log(1)']])],
    ['__MACOSX/._libs.zip', 'not-a-zip-sidecar']
  ]));
  assert.equal(safe, null);

  const hidden = findExecutableZipEntry(parsedEntries([
    ['__MACOSX/payload.zip', zipBuffer([['bin/tool.bat', 'echo hi']])]
  ]));
  assert.equal(hidden.suffix, '.bat');
  assert.equal(hidden.fileName, '__MACOSX/payload.zip/bin/tool.bat');
});

test('offline fixture counts sites, not non-site keys', () => {
  const keys = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).keys;
  const report = summarizeExecutableKeys(keys);
  assert.equal(report.mutate, false);
  assert.equal(report.siteCount, 4);
  assert.equal(report.objectCount, 7);
  assert.equal(report.ignoredNonSite, 2);
  assert.deepEqual(report.suffixCounts, {
    '.exe': 1,
    '.msi': 2,
    '.dmg': 1,
    '.apk': 1,
    '.bat': 1,
    '.ps1': 1
  });
  assert.deepEqual(report.sites.map((site) => site.websiteId), ['SITE0001', 'SITE0003', 'SITE0005', 'SITE0006']);
  assert.deepEqual(report.sites[0].sampleKeys, [
    'sites/u1/SITE0001/dist/app.EXE',
    'sites/u1/SITE0001/dist/tool.PS1'
  ]);
});

test('inventory script dry-run and fixture do not list or mutate', () => {
  let listed = 0;
  const dry = inventory.main([], {}, {
    stdout: () => {},
    stderr: () => {},
    listObjects: async () => { listed += 1; return []; }
  });
  return dry.then((code) => {
    assert.equal(code, 0);
    assert.equal(listed, 0);
    const secret = 'unit-test-secret-value';
    let err = '';
    return inventory.main(['--live'], { COS_SECRET_KEY: secret }, {
      stdout: () => {},
      stderr: (text) => { err += text; },
      listObjects: async () => { listed += 1; return []; }
    }).then((liveCode) => {
      assert.equal(liveCode, 2);
      assert.equal(listed, 0);
      assert.equal(err.includes(secret), false);
      assert.match(err, /未访问云端/);
    });
  });
});

test('inventory --live summarizes injected keys and blocks write methods', async () => {
  const secret = 'live-test-secret-value';
  let seen = null;
  let out = '';
  const code = await inventory.main(['--live', '--bucket', 'resource-game-1307257815'], {
    COS_SECRET_ID: 'test-secret-id',
    COS_SECRET_KEY: secret
  }, {
    stdout: (text) => { out += text; },
    stderr: (text) => { throw new Error(text); },
    listObjects: async (opts) => {
      seen = { ...opts, secretKey: opts.secretKey ? 'present' : '' };
      return ['sites/u1/SITE0001/dist/app.exe', 'sites/u1/SITE0001/dist/index.html'];
    }
  });
  assert.equal(code, 0);
  assert.equal(seen.secretKey, 'present');
  assert.equal(seen.bucket, 'resource-game-1307257815');
  assert.equal(out.includes(secret), false);
  const report = JSON.parse(out);
  assert.equal(report.mode, 'live');
  assert.equal(report.mutate, false);
  assert.equal(report.siteCount, 1);
  assert.equal(report.objectCount, 1);

  const calls = [];
  class FakeCos {
    getBucket(params, callback) {
      calls.push(params.Marker || '');
      const page = params.Marker
        ? { Contents: [{ Key: 'sites/u/S/b.bat' }], IsTruncated: false }
        : { Contents: [{ Key: 'sites/u/S/a.exe' }], IsTruncated: true, NextMarker: 'sites/u/S/a.exe' };
      callback(null, page);
    }

    deleteObject() {
      throw new Error('delete should be locked');
    }
  }
  const locked = { deleteObject() { return 'deleted'; }, getBucket() {} };
  inventory.lockReadOnly(locked);
  assert.throws(() => locked.deleteObject(), /read-only/);

  const keys = await inventory.listAllObjects({
    Cos: FakeCos,
    secretId: 'id',
    secretKey: 'secret',
    bucket: 'resource-game-1307257815',
    region: 'ap-chengdu',
    prefix: 'sites/'
  });
  assert.deepEqual(keys, ['sites/u/S/a.exe', 'sites/u/S/b.bat']);
  assert.deepEqual(calls, ['', 'sites/u/S/a.exe']);
  await assert.rejects(
    () => inventory.listAllObjects({
      Cos: FakeCos,
      secretId: 'id',
      secretKey: 'secret',
      bucket: 'b',
      region: 'ap-chengdu',
      prefix: ''
    }),
    /sites\//
  );
});

test('inventory CLI fixture matches the read-only report and refuses deletes', () => {
  const run = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/inventory-executable-sites.cjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  const fixture = run(['--fixture', 'scripts/fixtures/executable-site-keys.json']);
  assert.equal(fixture.status, 0, fixture.stderr);
  const report = JSON.parse(fixture.stdout);
  assert.equal(report.mode, 'fixture');
  assert.equal(report.mutate, false);
  assert.equal(report.live, false);
  assert.equal(report.siteCount, 4);
  assert.equal(report.objectCount, 7);
  const dry = run([]);
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.siteCount, null);
  assert.match(dryReport.archiveFollowUp, /内嵌 \.zip/);
  assert.match(dryReport.archiveFollowUp, /\.7z/);
  const removed = run(['--delete']);
  assert.equal(removed.status, 2);
  assert.match(removed.stderr, /只读/);
});
