import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScript, stubLocation, jsonResponse } from './load-script.js';

let OsmAuth;
beforeAll(() => {
  loadScript('translations.js', ['TRANSLATIONS', 'i18n']);
  OsmAuth = loadScript('osm_oauth.js', ['OsmAuth']).OsmAuth;
});

let loc;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  OsmAuth.ENVIRONMENT = 'production';
});
afterEach(() => loc?.restore());

describe('OsmAuth.parseOsmRef', () => {
  it.each([
    ['n123', { type: 'node', id: '123' }],
    ['w9', { type: 'way', id: '9' }],
    ['r5', { type: 'relation', id: '5' }],
    ['node/123', { type: 'node', id: '123' }],
    ['Way/42', { type: 'way', id: '42' }],
    ['relation/7', { type: 'relation', id: '7' }],
    ['  N77  ', { type: 'node', id: '77' }],
    ['555', { type: 'node', id: '555' }],
  ])('parses %j', (input, expected) => {
    expect(OsmAuth.parseOsmRef(input)).toEqual(expected);
  });

  it.each([null, undefined, '', 'x12', 'node/', 'node/abc', 'planet/1', 'n12x'])('rejects %j', (input) => {
    expect(OsmAuth.parseOsmRef(input)).toBeNull();
  });
});

describe('OsmAuth.getUrls / getChangesetUrl', () => {
  it('points at production by default', () => {
    expect(OsmAuth.getUrls()).toMatchObject({
      authUrl: 'https://www.openstreetmap.org/oauth2/authorize',
      apiBase: 'https://api.openstreetmap.org',
    });
    expect(OsmAuth.getChangesetUrl(5)).toBe('https://www.openstreetmap.org/changeset/5');
  });

  it('points at the dev sandbox when ENVIRONMENT=dev', () => {
    OsmAuth.ENVIRONMENT = 'dev';
    expect(OsmAuth.getUrls().apiBase).toBe('https://master.apis.dev.openstreetmap.org');
    expect(OsmAuth.getChangesetUrl(5)).toBe('https://master.apis.dev.openstreetmap.org/changeset/5');
  });
});

describe('OsmAuth.getRedirectUri', () => {
  it.each([
    ['https://x.example/index.html', 'https://x.example/'],
    ['https://x.example/', 'https://x.example/'],
    ['https://x.example/app/index.html', 'https://x.example/app/'],
  ])('normalises %s', (url, expected) => {
    loc = stubLocation(url);
    expect(OsmAuth.getRedirectUri()).toBe(expected);
  });
});

describe('OsmAuth.startLogin', () => {
  it('builds an authorize URL with PKCE S256 and an osm_-prefixed state', async () => {
    loc = stubLocation('https://x.example/#country=sa');
    await OsmAuth.startLogin('client-1');

    const url = new URL(loc.assigned);
    expect(url.origin + url.pathname).toBe('https://www.openstreetmap.org/oauth2/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('client-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('https://x.example/');
    expect(url.searchParams.get('scope')).toBe('read_prefs write_notes write_api');
    expect(url.searchParams.get('state')).toMatch(/^osm_[A-Za-z0-9\-._~]{32}$/);
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9\-_]{43}$/);
  });

  it('stores verifier, state and the return hash for the callback', async () => {
    loc = stubLocation('https://x.example/#country=sa');
    await OsmAuth.startLogin();
    const state = new URL(loc.assigned).searchParams.get('state');
    expect(sessionStorage.getItem('osm_oauth_state')).toBe(state);
    expect(sessionStorage.getItem('osm_oauth_code_verifier')).toHaveLength(64);
    expect(sessionStorage.getItem('osm_oauth_return_hash')).toBe('#country=sa');
  });

  it('never puts the code verifier in the URL', async () => {
    loc = stubLocation('https://x.example/');
    await OsmAuth.startLogin();
    expect(loc.assigned).not.toContain(sessionStorage.getItem('osm_oauth_code_verifier'));
  });
});

describe('OsmAuth.handleCallback', () => {
  const callbackAt = (query, hash = '') => {
    loc = stubLocation(`https://x.example/${query}${hash}`);
  };

  it('does nothing without a code', async () => {
    callbackAt('');
    expect(await OsmAuth.handleCallback()).toBe(false);
  });

  it('ignores a Wikidata callback (wd_ state) and leaves OSM session data alone', async () => {
    sessionStorage.setItem('osm_oauth_state', 'osm_keep');
    callbackAt('?code=abc&state=wd_other');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await OsmAuth.handleCallback()).toBe(false);
    expect(sessionStorage.getItem('osm_oauth_state')).toBe('osm_keep');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a mismatched state without exchanging the code', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    sessionStorage.setItem('osm_oauth_state', 'osm_expected');
    sessionStorage.setItem('osm_oauth_code_verifier', 'v');
    callbackAt('?code=abc&state=osm_forged');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await OsmAuth.handleCallback()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('osm_access_token')).toBeNull();
  });

  it('exchanges the code, stores the token and consumes the one-time session data', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    sessionStorage.setItem('osm_oauth_state', 'osm_good');
    sessionStorage.setItem('osm_oauth_code_verifier', 'verifier-1');
    sessionStorage.setItem('osm_oauth_return_hash', '#country=ae');
    callbackAt('?code=abc&state=osm_good');

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok', scope: 'write_api' }))
      .mockResolvedValueOnce(jsonResponse({ user: { display_name: 'Mapper' } }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await OsmAuth.handleCallback()).toBe(true);

    const [tokenUrl, init] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe('https://www.openstreetmap.org/oauth2/token');
    const body = new URLSearchParams(init.body);
    expect(body.get('code_verifier')).toBe('verifier-1');
    expect(body.get('grant_type')).toBe('authorization_code');

    expect(localStorage.getItem('osm_access_token')).toBe('tok');
    expect(OsmAuth.getUserName()).toBe('Mapper');
    expect(OsmAuth.isLoggedIn()).toBe(true);
    expect(sessionStorage.getItem('osm_oauth_state')).toBeNull();
    expect(sessionStorage.getItem('osm_oauth_code_verifier')).toBeNull();
    // Address bar is cleaned and the pre-login hash is restored.
    expect(replace.mock.calls[0][2]).toBe('https://x.example/#country=ae');
  });

  it('keeps the current hash over the saved one when both exist', async () => {
    const replace = vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sessionStorage.setItem('osm_oauth_state', 'osm_s');
    sessionStorage.setItem('osm_oauth_return_hash', '#old');
    callbackAt('?code=abc&state=osm_s', '#now');
    await OsmAuth.handleCallback();
    expect(replace.mock.calls[0][2]).toBe('https://x.example/#now');
  });

  it('returns false when the token endpoint rejects the code', async () => {
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    sessionStorage.setItem('osm_oauth_state', 'osm_s');
    sessionStorage.setItem('osm_oauth_code_verifier', 'v');
    callbackAt('?code=abc&state=osm_s');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, { status: 400 })));
    expect(await OsmAuth.handleCallback()).toBe(false);
    expect(OsmAuth.isLoggedIn()).toBe(false);
  });

  it('logout clears the stored identity', () => {
    localStorage.setItem('osm_access_token', 't');
    localStorage.setItem('osm_user_name', 'u');
    OsmAuth.logout();
    expect(OsmAuth.isLoggedIn()).toBe(false);
    expect(OsmAuth.getUserName()).toBeNull();
  });
});

describe('OsmAuth.generateChangesetComment', () => {
  const it1 = { qid: 'Q1', nameAr: 'الخبر', nameEn: 'Al Khobar', osmRef: 'n5' };

  it('describes a single link with both names, the ref and the country', () => {
    expect(OsmAuth.generateChangesetComment([it1], 'sa')).toBe(
      'Link "الخبر (Al Khobar)" to Wikidata Q1 on n5 in Saudi Arabia #osm-wikidata-gcc'
    );
  });

  it('accepts a bare item and a QID without the Q prefix', () => {
    expect(OsmAuth.generateChangesetComment({ qid: '9', nameEn: 'X' }, 'om')).toBe(
      'Link "X" to Wikidata Q9 in Oman #osm-wikidata-gcc'
    );
  });

  it('lists up to three names for small batches', () => {
    const list = [1, 2, 3].map((n) => ({ qid: `Q${n}`, nameEn: `N${n}` }));
    expect(OsmAuth.generateChangesetComment(list, 'kw')).toBe(
      'Link 3 features ("N1", "N2", "N3") to Wikidata in Kuwait #osm-wikidata-gcc'
    );
  });

  it('summarises larger batches with a +N more suffix', () => {
    const list = Array.from({ length: 10 }, (_, n) => ({ qid: `Q${n}`, nameEn: `N${n}` }));
    expect(OsmAuth.generateChangesetComment(list, 'qa')).toBe(
      'Link 10 features (N0, N1, N2, +7 more) to Wikidata in Qatar #osm-wikidata-gcc'
    );
  });

  it('always carries the hashtag and falls back to GCC for an unknown country', () => {
    expect(OsmAuth.generateChangesetComment([it1], '')).toContain('in GCC #osm-wikidata-gcc');
  });
});

describe('OsmAuth._truncateTag', () => {
  it('leaves short values untouched', () => {
    expect(OsmAuth._truncateTag('abc')).toBe('abc');
  });

  it('cuts to 255 characters including the ellipsis', () => {
    const out = OsmAuth._truncateTag('a'.repeat(400));
    expect(Array.from(out)).toHaveLength(255);
    expect(out.endsWith('…')).toBe(true);
  });

  it('counts code points, not UTF-16 units, so emoji are not split', () => {
    const out = OsmAuth._truncateTag('😀'.repeat(300));
    expect(Array.from(out)).toHaveLength(255);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe('OsmAuth.isAuthenticated', () => {
  it('mirrors isLoggedIn accurately', () => {
    expect(OsmAuth.isAuthenticated()).toBe(false);
    localStorage.setItem('osm_access_token', 'valid_token');
    expect(OsmAuth.isAuthenticated()).toBe(true);
    OsmAuth.logout();
    expect(OsmAuth.isAuthenticated()).toBe(false);
  });
});

describe('OsmAuth.repairOsmTag', () => {
  it('throws NOT_AUTHENTICATED when no token is present', async () => {
    await expect(OsmAuth.repairOsmTag('node/123', 'migrate', { targetKey: 'brand:wikidata', newQid: 'Q3327046' }))
      .rejects.toThrow('NOT_AUTHENTICATED');
  });

  it('throws Invalid OSM Reference on invalid input', async () => {
    localStorage.setItem('osm_access_token', 'test_token');
    await expect(OsmAuth.repairOsmTag('invalid_ref', 'migrate', { targetKey: 'brand:wikidata', newQid: 'Q3327046' }))
      .rejects.toThrow('Invalid OSM Reference');
  });

  it('adds only the tags the live element lacks, and is stale once someone added the main one', async () => {
    const xml = (extra) => `<osm><node id="5" version="1" lat="24.7" lon="46.7"><tag k="amenity" v="cafe"/>${extra}</node></osm>`;
    const preview = (extra) => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => xml(extra) })));
      return OsmAuth.previewOsmTagRepair('node/5', 'add', {
        fromTag: 'brand:wikidata', tags: { brand: 'Costa', 'brand:wikidata': 'Q608845' }, expectedValue: '',
      });
    };
    const added = (p) => p.diff.filter((r) => r.op !== 'same').map((r) => [r.op, r.key, r.after]);

    const fresh = await preview('');
    expect(added(fresh)).toEqual([['add', 'brand', 'Costa'], ['add', 'brand:wikidata', 'Q608845']]);
    expect([fresh.changed, fresh.stale]).toEqual([true, false]);
    expect(fresh.defaultComment).toContain('Add brand:wikidata=Q608845 to node/5');

    expect(added(await preview('<tag k="brand" v="Costa Coffee"/>'))).toEqual([['add', 'brand:wikidata', 'Q608845']]);
    expect((await preview('<tag k="brand:wikidata" v="Q1"/>')).stale).toBe(true);
  });

  it('successfully migrates wikidata tag to brand:wikidata and closes changeset', async () => {
    localStorage.setItem('osm_access_token', 'test_token');
    localStorage.setItem('osm_user_name', 'TestMapper');

    const nodeXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="123" version="2" lat="24.7" lon="46.7">
    <tag k="name" v="Costa Coffee"/>
    <tag k="wikidata" v="Q3327046"/>
  </node>
</osm>`;

    let changesetBody = '';
    let updateBody = '';
    let changesetClosed = false;

    const fetchMock = vi.fn().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/0.6/node/123') && (!init || init.method === 'GET')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => nodeXml
        });
      }
      if (urlStr.endsWith('/api/0.6/changeset/create') && init.method === 'PUT') {
        changesetBody = init.body;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => '9991'
        });
      }
      if (urlStr.endsWith('/api/0.6/node/123') && init.method === 'PUT') {
        updateBody = init.body;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => '3'
        });
      }
      if (urlStr.endsWith('/api/0.6/changeset/9991/close') && init.method === 'PUT') {
        changesetClosed = true;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: async () => ''
        });
      }
      return Promise.reject(new Error(`Unexpected fetch call to ${urlStr}`));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await OsmAuth.repairOsmTag('node/123', 'migrate', {
      fromTag: 'wikidata',
      targetKey: 'brand:wikidata',
      newQid: 'Q3327046',
      featureName: 'Costa Coffee',
      countryCode: 'sa'
    });

    expect(result.success).toBe(true);
    expect(result.changesetId).toBe('9991');
    expect(result.version).toBe('3');
    expect(result.url).toBe('https://www.openstreetmap.org/node/123');
    expect(result.changesetUrl).toBe('https://www.openstreetmap.org/changeset/9991');
    expect(changesetClosed).toBe(true);

    // Verify changeset tags
    expect(changesetBody).toContain('Migrate wikidata tag to brand:wikidata=Q3327046');
    expect(changesetBody).toContain('#osm-wikidata-gcc');

    // Verify updated element XML
    expect(updateBody).toContain('changeset="9991"');
    expect(updateBody).toContain('<tag k="brand:wikidata" v="Q3327046"/>');
    expect(updateBody).not.toContain('<tag k="wikidata"');

    // Verify saved to history
    const history = OsmAuth.getChangesetHistory();
    expect(history.length).toBeGreaterThan(0);
    expect(history[0].changesetId).toBe('9991');
    expect(history[0].items[0].name).toBe('Costa Coffee');
  });

  it('successfully replaces tag with normalized QID', async () => {
    localStorage.setItem('osm_access_token', 'test_token');

    const nodeXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="456" version="1" lat="24.7" lon="46.7">
    <tag k="wikidata" v="12345"/>
  </node>
</osm>`;

    let updateBody = '';
    const fetchMock = vi.fn().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/0.6/node/456') && (!init || init.method === 'GET')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => nodeXml });
      }
      if (urlStr.endsWith('/api/0.6/changeset/create')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => '9992' });
      }
      if (urlStr.endsWith('/api/0.6/node/456') && init.method === 'PUT') {
        updateBody = init.body;
        return Promise.resolve({ ok: true, status: 200, text: async () => '2' });
      }
      if (urlStr.endsWith('/api/0.6/changeset/9992/close')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => '' });
      }
      return Promise.reject(new Error(`Unexpected fetch call to ${urlStr}`));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await OsmAuth.repairOsmTag('node/456', 'replace', {
      fromTag: 'wikidata',
      newQid: '12345'
    });

    expect(result.success).toBe(true);
    expect(result.version).toBe('2');
    expect(updateBody).toContain('<tag k="wikidata" v="Q12345"/>');
  });

  it('successfully removes invalid wikidata tag', async () => {
    localStorage.setItem('osm_access_token', 'test_token');

    const nodeXml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="789" version="1" lat="24.7" lon="46.7">
    <tag k="name" v="Old place"/>
    <tag k="wikidata" v="Q999999999"/>
  </node>
</osm>`;

    let updateBody = '';
    const fetchMock = vi.fn().mockImplementation((url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/0.6/node/789') && (!init || init.method === 'GET')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => nodeXml });
      }
      if (urlStr.endsWith('/api/0.6/changeset/create')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => '9993' });
      }
      if (urlStr.endsWith('/api/0.6/node/789') && init.method === 'PUT') {
        updateBody = init.body;
        return Promise.resolve({ ok: true, status: 200, text: async () => '2' });
      }
      if (urlStr.endsWith('/api/0.6/changeset/9993/close')) {
        return Promise.resolve({ ok: true, status: 200, text: async () => '' });
      }
      return Promise.reject(new Error(`Unexpected fetch call to ${urlStr}`));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await OsmAuth.repairOsmTag('node/789', 'remove', {
      fromTag: 'wikidata'
    });

    expect(result.success).toBe(true);
    expect(updateBody).not.toContain('k="wikidata"');
    expect(updateBody).toContain('<tag k="name" v="Old place"/>');
  });
});

/** Stateful fake OSM API holding one tag list per element. */
function fakeOsm(elements) {
  const log = { changesets: 0, puts: [], closed: 0 };
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const ok = (body) => ({ ok: true, status: 200, text: async () => String(body) });
    if (url.endsWith('/changeset/create')) return ok(`${900 + ++log.changesets}`);
    if (url.endsWith('/close')) return log.closed++, ok('');
    const ref = url.split('/api/0.6/')[1];
    if (init.method === 'PUT') {
      log.puts.push(ref);
      const doc = new DOMParser().parseFromString(init.body, 'application/xml');
      elements[ref] = Object.fromEntries([...doc.querySelectorAll('tag')].map((t) => [t.getAttribute('k'), t.getAttribute('v')]));
      return ok('2');
    }
    const [type, id] = ref.split('/');
    const tags = Object.entries(elements[ref]).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join('');
    return ok(`<osm><${type} id="${id}" version="1" lat="1" lon="2">${tags}</${type}></osm>`);
  }));
  return log;
}

describe('linking never overwrites another wikidata value', () => {
  beforeEach(() => {
    localStorage.setItem('osm_access_token', 'T');
    window.currentLang = 'en';
    vi.stubGlobal('LiveVerifier', { markVerifiedLocally: vi.fn() });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    delete window.currentLang;
    vi.unstubAllGlobals();
  });

  it('single link throws WIKIDATA_CONFLICT before opening a changeset', async () => {
    const elements = { 'node/1': { name: 'X', wikidata: 'Q999' } };
    const log = fakeOsm(elements);
    const err = await OsmAuth.linkOsmElement('node/1', 'Q1').catch((e) => e);
    expect(err).toMatchObject({ code: 'WIKIDATA_CONFLICT', existingQid: 'Q999' });
    expect(err.message).toContain('Q999');
    expect(log.changesets).toBe(0);
    expect(elements['node/1'].wikidata).toBe('Q999');
  });

  it('single link still fills a missing or empty tag', async () => {
    const elements = { 'node/1': { name: 'X' }, 'node/2': { wikidata: '' } };
    fakeOsm(elements);
    await OsmAuth.linkOsmElement('node/1', 'Q1');
    await OsmAuth.linkOsmElement('node/2', 'Q2');
    expect(elements).toEqual({ 'node/1': { name: 'X', wikidata: 'Q1' }, 'node/2': { wikidata: 'Q2' } });
  });

  it('batch fails only the conflicting item, also when two QIDs target one element', async () => {
    const elements = { 'node/1': { name: 'X' } };
    const log = fakeOsm(elements);
    const res = await OsmAuth.linkOsmElementsBatch([{ osmRef: 'n1', qid: 'Q1' }, { osmRef: 'n1', qid: 'Q2' }]);
    expect(res).toMatchObject({ successCount: 1, failCount: 1 });
    expect(res.results[1]).toMatchObject({ success: false, qid: 'Q2', code: 'WIKIDATA_CONFLICT', existingQid: 'Q1' });
    expect(elements['node/1'].wikidata).toBe('Q1');
    expect(log).toMatchObject({ puts: ['node/1'], closed: 1 });
  });

  it('refuses more than 100 items before opening a changeset', async () => {
    const log = fakeOsm({});
    const items = Array.from({ length: 101 }, (_, i) => ({ osmRef: `n${i + 1}`, qid: `Q${i + 1}` }));
    await expect(OsmAuth.linkOsmElementsBatch(items)).rejects.toThrow(/100/);
    expect(log.changesets).toBe(0);
  });

  it('localizes the progress messages', async () => {
    window.currentLang = 'ar';
    fakeOsm({ 'node/1': {} });
    const messages = [];
    await OsmAuth.linkOsmElementsBatch([{ osmRef: 'n1', qid: 'Q1', nameAr: 'مسجد' }], '', 'sa', (p) => messages.push(p.message));
    expect(messages).toEqual([
      'جارٍ فتح مجموعة تعديل في OSM...',
      'جارٍ تحديث 1/1: مسجد (n1)...',
      'جارٍ إغلاق مجموعة التعديل في OSM...',
    ]);
  });
});

it('exportHistoryCsv neutralises spreadsheet formulas', () => {
  let csv = '';
  vi.stubGlobal('Blob', class { constructor(parts) { csv = parts.join(''); } });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:x' });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  localStorage.setItem('osm_wd_changeset_history', JSON.stringify([{
    changesetId: '1', timestamp: 0, user: '@me', comment: '=HYPERLINK("x")', items: [{ name: '+1', qid: 'Q1', osmRef: 'n1', status: '-x' }],
  }]));
  OsmAuth.exportHistoryCsv();
  vi.unstubAllGlobals();
  for (const cell of [`"'@me"`, `"'=HYPERLINK(""x"")"`, `"'+1"`, `"'-x"`, '"Q1"']) expect(csv).toContain(cell);
});
