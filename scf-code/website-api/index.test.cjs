const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');
const logGuard = require('../../scripts/log-leak-guard.cjs').installLogLeakGuard();

const { randomTestSecret } = require('../../scripts/test-jwt.cjs');
Object.assign(process.env, {
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'test',
  MYSQL_PASSWORD: 'test',
  MYSQL_DATABASE: 'test',
  JWT_SECRET: randomTestSecret(),
  FEISHU_APP_ID: 'cli_test',
  FEISHU_APP_SECRET: 'secret_test'
});

let queryImpl = async (sql) => { throw new Error(`Unexpected query: ${sql}`); };
let directoryImpl = {};

const dbModulePath = require.resolve('./shared/db.js');
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: {
    query: (...args) => queryImpl(...args),
    transaction: async (callback) => callback({
      query: async (...args) => [await queryImpl(...args), []]
    })
  }
};

const directoryModulePath = require.resolve('./shared/feishu-directory.js');
const ActualDirectoryError = require(directoryModulePath).FeishuDirectoryError;
require.cache[directoryModulePath] = {
  id: directoryModulePath,
  filename: directoryModulePath,
  loaded: true,
  exports: {
    FeishuDirectoryError: ActualDirectoryError,
    createFeishuDirectoryClient: () => ({
      getUser: (...args) => directoryImpl.getUser(...args),
      getDepartment: (...args) => directoryImpl.getDepartment(...args),
      resolveUserByEmail: (...args) => directoryImpl.resolveUserByEmail(...args),
      listDepartments: (...args) => directoryImpl.listDepartments(...args),
      listUsers: (...args) => directoryImpl.listUsers(...args),
      getUserDepartmentClosure: (...args) => directoryImpl.getUserDepartmentClosure(...args)
    })
  }
};

let githubImpl = {};
const githubModulePath = require.resolve('./shared/github-directory.js');
const ActualGithubError = require(githubModulePath).GithubDirectoryError;
require.cache[githubModulePath] = {
  id: githubModulePath,
  filename: githubModulePath,
  loaded: true,
  exports: {
    GithubDirectoryError: ActualGithubError,
    createGithubDirectoryClient: () => ({
      searchUsers: (...args) => githubImpl.searchUsers(...args),
      getUserById: (...args) => githubImpl.getUserById(...args),
      getUserByLogin: (...args) => githubImpl.getUserByLogin(...args)
    })
  }
};

const websiteApi = require('./index.js');
const geoipLoadedAtRequire = Object.keys(require.cache).some((k) => k.includes(`${require('path').sep}geoip-lite${require('path').sep}`));
const { main, setCustomDomainRuntime } = websiteApi;
const { sign } = require('./shared/jwt.js');

function request(action, body = {}, userId = 'user-feishu', tokenEmail = `${userId}@demox.example`) {
  const token = sign({ userId, email: tokenEmail });
  return main({
    path: `/website/${action.replaceAll('_', '-')}`,
    httpMethod: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: { action, ...body }
  });
}

function ownerAccessQueries(sql) {
  if (sql.includes('FROM user_roles')) return [];
  if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) return [];
  if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) {
    return [{ id: 42, user_id: 'project-owner', project_role: 'owner' }];
  }
  return null;
}

test.beforeEach(() => {
  setCustomDomainRuntime({
    lookupGatewayAddresses: async () => ['119.91.123.2'],
    lookupHostAddresses: async () => [],
    lookupNameservers: async () => [],
    probeIcpHttp: async () => ({ ok: true, status: 301, location: 'https://x/', server: 'nginx' }),
    probeIcpTls: async () => ({ handshake: true }),
    probeHttps: async () => ({ ok: true, status: 200 }),
    provision: async () => ({ ok: true })
  });
  directoryImpl = {
    getUser: async (openId) => ({ open_id: openId, name: 'Feishu Person', status: { is_resigned: false } }),
    getDepartment: async (id) => ({ open_department_id: id, name: 'Engineering', status: { is_deleted: false } }),
    resolveUserByEmail: async (email) => ({ openId: 'ou_target', name: 'Feishu Person', email }),
    listDepartments: async () => [],
    listUsers: async () => [],
    getUserDepartmentClosure: async () => ({ departmentIds: [] })
  };
  githubImpl = {
    searchUsers: async () => [],
    getUserById: async (id) => ({ id: String(id), login: 'octocat', name: 'The Octocat', avatarUrl: 'https://example/a.png' }),
    getUserByLogin: async (login) => ({ id: '1', login, name: login, avatarUrl: null })
  };
});

test('project deletion requires authentication', async () => {
  let queried = false;
  queryImpl = async () => {
    queried = true;
    return [];
  };

  const response = await main({
    path: '/website/delete-project',
    httpMethod: 'POST',
    headers: {},
    body: { action: 'delete_project', id: 42 }
  });
  const body = JSON.parse(response.body);
  assert.equal(body.success, false);
  assert.equal(body.error, '未登录或token已过期');
  assert.equal(queried, false);
});

test('platform role list reports linked login providers without exposing provider ids', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('information_schema.COLUMNS')) {
      if (sql.includes('COUNT(*)')) return [{ c: 1 }];
      return [{ COLUMN_NAME: 'file_count' }, { COLUMN_NAME: 'storage_size' }, { COLUMN_NAME: 'deployed_size' }, { COLUMN_NAME: 'pro_expires_at' }];
    }
    if (sql.includes('deployed_size IS NULL')) return [{ c: 0 }];
    if (sql.includes('SELECT ur.user_id') && sql.includes('u.nickname') && sql.includes('u.github_id') && sql.includes('u.feishu_open_id')) {
      return [
        { user_id: 'github-user', email: 'github@example.com', nickname: 'GitHub User', roles: ['user'], github_id: '1', feishu_open_id: null, sites_count: 3, storage_bytes: 4096 },
        { user_id: 'feishu-user', email: 'feishu@example.com', nickname: '飞书用户', roles: ['user'], github_id: null, feishu_open_id: 'ou_1', sites_count: 0, storage_bytes: 0 },
        { user_id: 'linked-user', email: 'linked@example.com', nickname: 'Linked User', roles: ['user'], github_id: '2', feishu_open_id: 'ou_2', sites_count: 1, storage_bytes: 1024 },
        { user_id: 'email-user', email: 'email@example.com', nickname: '', roles: ['user'], github_id: null, feishu_open_id: null, sites_count: 0, storage_bytes: 0 }
      ];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('list_user_roles', {}, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.deepEqual(body.data.map((item) => item.authProviders), [
    ['github'], ['feishu'], ['github', 'feishu'], []
  ]);
  assert.deepEqual(body.data.map((item) => item.nickname), [
    'GitHub User', '飞书用户', 'Linked User', ''
  ]);
  assert.equal('github_id' in body.data[0], false);
  assert.equal('feishu_open_id' in body.data[0], false);
  assert.deepEqual(body.data.map((item) => item.siteCount), [3, 0, 1, 0]);
  assert.deepEqual(body.data.map((item) => item.storageBytes), [4096, 0, 1024, 0]);
});

test('admin user overview returns project, site, and traffic board', async () => {
  queryImpl = async (sql, params) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }, { COLUMN_NAME: 'file_count' }, { COLUMN_NAME: 'storage_size' }, { COLUMN_NAME: 'deployed_size' }];
    if (sql.includes('deployed_size IS NULL')) return [{ c: 0 }];
    if (sql.includes('FROM user_roles WHERE user_id')) {
      return params && params[0] === 'board-user'
        ? [{ roles: ['user', 'pro'], pro_expires_at: null }]
        : [{ roles: ['admin', 'user'] }];
    }
    if (sql.includes('FROM users WHERE id')) {
      return [{
        id: 'board-user',
        email: 'board@example.com',
        nickname: '看板用户',
        github_id: '1',
        feishu_open_id: null,
        created_at: '2026-01-01T00:00:00Z'
      }];
    }
    if (sql.includes('SELECT * FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', name: '普通用户', priority: 10, deployment_limit: 10, max_file_size: 1, max_file_count: 10 }];
    }
    if (sql.includes('FROM projects WHERE user_id') && sql.includes('archived')) {
      return [{ projects: 2, archivedProjects: 1 }];
    }
    if (sql.includes('COUNT(*) AS sites') && sql.includes('FROM websites WHERE user_id')) {
      return [{ sites: 3, files: 12, storage: 4096 }];
    }
    if (sql.includes('FROM site_path_daily_stats') && sql.includes('GROUP BY s.stat_date')) {
      return [
        { stat_date: '2026-08-20', views: 10 },
        { stat_date: '2026-08-25', views: 4 }
      ];
    }
    if (sql.includes('FROM site_path_daily_stats') && sql.includes('COALESCE(SUM(s.views)')) {
      return [{ views: 99 }];
    }
    if (sql.includes('FROM projects p') && sql.includes('WHERE p.user_id')) {
      return [{
        id: 8,
        project_key: 'proj_demo',
        name: 'Demo',
        slug: 'demo',
        archived: 0,
        updated_at: '2026-08-20T00:00:00Z'
      }];
    }
    if (sql.includes('FROM websites w') && sql.includes('views30d')) {
      return [
        {
          website_id: 'SITE1',
          name: 'Landing',
          subdomain: 'hello',
          subdomain_domain: 'demox.site',
          url: null,
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-20T00:00:00Z',
          project_id: 8,
          project_key: 'proj_demo',
          project_name: 'Demo',
          storage: 2048,
          views30d: 14
        },
        {
          website_id: 'SITE2',
          name: 'Orphan',
          subdomain: null,
          subdomain_domain: null,
          url: 'https://orphan.example',
          created_at: '2026-08-02T00:00:00Z',
          updated_at: '2026-08-21T00:00:00Z',
          project_id: null,
          project_key: null,
          project_name: null,
          storage: 512,
          views30d: 2
        }
      ];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('get_user_overview', { uid: 'board-user' }, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.user.email, 'board@example.com');
  assert.equal(body.counts.projects, 2);
  assert.equal(body.counts.sites, 3);
  assert.equal(body.traffic.viewsAll, 99);
  assert.equal(body.traffic.views30d, 14);
  assert.equal(body.projects[0].name, 'Demo');
  assert.equal(body.projects[0].websitesCount, 1);
  assert.equal(body.projects[0].sites[0].websiteId, 'SITE1');
  assert.equal(body.sites[0].websiteId, 'SITE1');
  assert.equal(body.sites[0].views30d, 14);
  assert.equal(body.sites[0].storage, 2048);
  assert.equal(body.ungroupedSites[0].websiteId, 'SITE2');
});

test('admin platform overview returns live product counts and traffic', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }, { COLUMN_NAME: 'file_count' }, { COLUMN_NAME: 'storage_size' }, { COLUMN_NAME: 'deployed_size' }];
    if (sql.includes('deployed_size IS NULL')) return [{ c: 0 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT COUNT(*) AS c FROM users WHERE created_at')) return [{ c: 2 }];
    if (sql.includes('SELECT COUNT(*) AS c FROM users')) return [{ c: 12 }];
    if (sql.includes('COUNT(*) AS sites') && sql.includes('FROM websites')) {
      return [{ sites: 9, usersWithSites: 6, storage: 2048 }];
    }
    if (sql.includes('FROM websites WHERE created_at')) return [{ c: 1 }];
    if (sql.includes('FROM projects') && sql.includes('archived')) {
      return [{ projects: 5, archivedProjects: 1 }];
    }
    if (sql.includes('SELECT roles, pro_expires_at FROM user_roles')) {
      return [
        { roles: ['admin', 'user'], pro_expires_at: null },
        { roles: ['user', 'pro'], pro_expires_at: null },
        { roles: ['user', 'pro'], pro_expires_at: '2020-01-01T00:00:00Z' }
      ];
    }
    if (sql.includes('FROM site_path_daily_stats') && sql.includes('GROUP BY stat_date')) {
      return [{ stat_date: '2026-08-24', views: 20 }, { stat_date: '2026-08-25', views: 5 }];
    }
    if (sql.includes('FROM site_path_daily_stats') && sql.includes('COALESCE(SUM(views)')) {
      return [{ views: 80 }];
    }
    if (sql.includes('FROM websites w') && sql.includes('views30d')) {
      return [{
        website_id: 'HOT1',
        name: 'Hot Site',
        subdomain: 'hot',
        subdomain_domain: 'demox.site',
        url: null,
        user_id: 'board-user',
        nickname: '看板用户',
        email: 'board@example.com',
        views30d: 25,
        storage: 8192
      }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('get_platform_overview', {}, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.counts.users, 12);
  assert.equal(body.counts.sites, 9);
  assert.equal(body.counts.proActive, 1);
  assert.equal(body.counts.proExpired, 1);
  assert.equal(body.counts.admins, 1);
  assert.equal(body.traffic.viewsAll, 80);
  assert.equal(body.traffic.views30d, 25);
  assert.equal(body.topSites[0].websiteId, 'HOT1');
  assert.equal(body.topSites[0].storage, 8192);
  assert.equal(body.counts.bucketStorage, null);
  assert.equal(body.counts.bucketObjects, null);
});

test('admin user overview rejects a missing uid', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    throw new Error(`Unexpected query: ${sql}`);
  };
  const body = JSON.parse((await request('get_user_overview', {}, 'platform-admin')).body);
  assert.equal(body.success, false);
  assert.match(body.message, /UID/);
});

test('platform role updates normalize roles and keep the baseline user role', async () => {
  let savedRoles = null;
  queryImpl = async (sql, params) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [
        { id: 'user', priority: 10 },
        { id: 'pro', priority: 50 },
        { id: 'admin', priority: 100 }
      ];
    }
    if (sql.includes('SELECT id FROM users WHERE id = ?')) return [{ id: params[0] }];
    if (sql.includes('SELECT roles, pro_expires_at FROM user_roles')) return [];
    if (sql.includes('INSERT INTO user_roles')) {
      savedRoles = JSON.parse(params[1]);
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('set_user_role', {
    uid: 'target-user',
    role: ['PRO', 'pro']
  }, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.deepEqual(body.role, ['user', 'pro']);
  assert.deepEqual(savedRoles, ['user', 'pro']);
  assert.equal(body.proLifetime, false);
  assert.equal(typeof body.proExpiresAt, 'string');
});

test('granting pro without duration defaults to 30 days and can be lifetime', async () => {
  let savedExpiry = null;
  queryImpl = async (sql, params) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', priority: 10 }, { id: 'pro', priority: 50 }, { id: 'admin', priority: 100 }];
    }
    if (sql.includes('SELECT id FROM users WHERE id = ?')) return [{ id: params[0] }];
    if (sql.includes('SELECT roles, pro_expires_at FROM user_roles')) return [];
    if (sql.includes('INSERT INTO user_roles')) {
      savedExpiry = params[2];
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const timed = JSON.parse((await request('set_user_role', {
    uid: 'member-user',
    role: ['pro']
  }, 'platform-admin')).body);
  assert.equal(timed.success, true, JSON.stringify(timed));
  assert.ok(savedExpiry instanceof Date);
  assert.equal(timed.remainingDays, 30);

  const forever = JSON.parse((await request('set_user_role', {
    uid: 'member-user',
    role: ['pro'],
    proLifetime: true
  }, 'platform-admin')).body);
  assert.equal(forever.success, true, JSON.stringify(forever));
  assert.equal(forever.proLifetime, true);
  assert.equal(forever.proExpiresAt, null);
});

test('re-granting expired pro without days starts a new 30-day period', async () => {
  let savedExpiry = null;
  queryImpl = async (sql, params) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('SELECT roles, pro_expires_at FROM user_roles')) {
      return [{ roles: ['user', 'pro'], pro_expires_at: '2020-01-01T00:00:00Z' }];
    }
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', priority: 10 }, { id: 'pro', priority: 50 }, { id: 'admin', priority: 100 }];
    }
    if (sql.includes('SELECT id FROM users WHERE id = ?')) return [{ id: params[0] }];
    if (sql.includes('INSERT INTO user_roles')) {
      savedExpiry = params[2];
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('set_user_role', {
    uid: 'expired-member',
    role: ['pro']
  }, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.ok(savedExpiry instanceof Date);
  assert.ok(savedExpiry.getTime() > Date.now());
  assert.equal(body.remainingDays, 30);
  assert.equal(body.proLifetime, false);
});

test('platform role updates reject unknown or disabled roles before writing', async () => {
  let wrote = false;
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', priority: 10 }, { id: 'admin', priority: 100 }];
    }
    if (sql.includes('INSERT INTO user_roles')) wrote = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('set_user_role', {
    uid: 'target-user',
    role: ['pro']
  }, 'platform-admin')).body);
  assert.equal(body.success, false);
  assert.equal(body.code, 'INVALID_USER_ROLE');
  assert.match(body.message, /pro/);
  assert.equal(wrote, false);
});

test('platform role updates reject a UID that has no user or legacy role record', async () => {
  let wrote = false;
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('SELECT user_id FROM user_roles')) return [];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', priority: 10 }, { id: 'pro', priority: 50 }, { id: 'admin', priority: 100 }];
    }
    if (sql.includes('SELECT id FROM users WHERE id = ?')) return [];
    if (sql.includes('INSERT INTO user_roles')) wrote = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('set_user_role', {
    uid: 'missing-user',
    role: ['pro']
  }, 'platform-admin')).body);
  assert.equal(body.success, false);
  assert.equal(body.code, 'USER_NOT_FOUND');
  assert.equal(wrote, false);
});

test('a platform admin cannot remove or reset their own admin role', async () => {
  let wrote = false;
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS')) return [{ c: 1 }];
    if (sql.includes('FROM user_roles WHERE user_id')) return [{ roles: ['admin', 'user'] }];
    if (sql.includes('SELECT id, priority FROM roles WHERE enabled = 1')) {
      return [{ id: 'user', priority: 10 }, { id: 'admin', priority: 100 }];
    }
    if (sql.includes('INSERT INTO user_roles') || sql.includes('DELETE FROM user_roles')) wrote = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const demotion = JSON.parse((await request('set_user_role', {
    uid: 'platform-admin',
    role: ['user']
  }, 'platform-admin')).body);
  assert.equal(demotion.success, false);
  assert.equal(demotion.code, 'SELF_ADMIN_ROLE_REQUIRED');

  const reset = JSON.parse((await request('delete_user_role', {
    uid: 'platform-admin'
  }, 'platform-admin')).body);
  assert.equal(reset.success, false);
  assert.equal(reset.code, 'SELF_ADMIN_ROLE_REQUIRED');
  assert.equal(wrote, false);
});

test('project admins cannot delete a project they do not own', async () => {
  let deleteAttempted = false;
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'team-project' }];
    }
    if (sql.includes('DELETE')) deleteAttempted = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'project-admin')).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'PROJECT_DELETE_FORBIDDEN');
  assert.equal(deleteAttempted, false);
});

test('default projects cannot be deleted', async () => {
  let websiteCheckAttempted = false;
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'default' }];
    }
    if (sql.includes('FROM websites')) websiteCheckAttempted = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'project-owner')).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'DEFAULT_PROJECT_DELETE_FORBIDDEN');
  assert.equal(websiteCheckAttempted, false);
});

test('projects containing websites cannot be deleted', async () => {
  let deleteAttempted = false;
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'team-project' }];
    }
    if (sql.includes('FROM websites') && sql.includes('FOR UPDATE')) return [{ id: 9 }];
    if (sql.includes('DELETE')) deleteAttempted = true;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'project-owner')).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'PROJECT_NOT_EMPTY');
  assert.equal(deleteAttempted, false);
});

test('an owner deletes an empty project and its collaboration data in one guarded transaction', async () => {
  const deletionOrder = [];
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'team-project' }];
    }
    if (sql.includes('FROM websites') && sql.includes('FOR UPDATE')) return [];
    if (sql.startsWith('DELETE FROM project_rows')) { deletionOrder.push('rows'); return { affectedRows: 0 }; }
    if (sql.startsWith('DELETE FROM project_tables')) { deletionOrder.push('tables'); return { affectedRows: 0 }; }
    if (sql.startsWith('DELETE FROM project_db_credentials')) { deletionOrder.push('credentials'); return { affectedRows: 0 }; }
    if (sql.startsWith('DELETE FROM project_feishu_grants')) { deletionOrder.push('grants'); return { affectedRows: 2 }; }
    if (sql.startsWith('DELETE FROM project_invitations')) { deletionOrder.push('invitations'); return { affectedRows: 1 }; }
    if (sql.startsWith('DELETE FROM project_members')) { deletionOrder.push('members'); return { affectedRows: 3 }; }
    if (sql.includes('DELETE p FROM projects p')) {
      assert.match(sql, /NOT EXISTS[\s\S]+FROM websites/);
      deletionOrder.push('project');
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.deleted, true);
  assert.deepEqual(deletionOrder, ['rows', 'tables', 'credentials', 'grants', 'invitations', 'members', 'project']);
});

test('a platform admin can delete another owners empty project', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [{ roles: ['admin'] }];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'team-project' }];
    }
    if (sql.includes('FROM websites') && sql.includes('FOR UPDATE')) return [];
    if (sql.startsWith('DELETE FROM project_')) return { affectedRows: 0 };
    if (sql.includes('DELETE p FROM projects p')) return { affectedRows: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'platform-admin')).body);
  assert.equal(body.success, true, JSON.stringify(body));
});

test('project deletion fails closed if the final empty-project guard no longer matches', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('FROM projects WHERE id') && sql.includes('FOR UPDATE')) {
      return [{ id: 42, user_id: 'project-owner', slug: 'team-project' }];
    }
    if (sql.includes('FROM websites') && sql.includes('FOR UPDATE')) return [];
    if (sql.startsWith('DELETE FROM project_')) return { affectedRows: 1 };
    if (sql.includes('DELETE p FROM projects p')) return { affectedRows: 0 };
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('delete_project', { id: 42 }, 'project-owner')).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'PROJECT_DELETE_CONFLICT');
});

test('moving a site locks and rechecks the target project before changing its project id', async () => {
  const writes = [];
  queryImpl = async (sql) => {
    if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
      return [{ id: 7, website_id: 'MOVESITE', user_id: 'project-owner', project_id: 9 }];
    }
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) return [];
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) {
      return [{ id: 42, user_id: 'project-owner', archived: 0, project_role: 'owner' }];
    }
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('SELECT id FROM projects') && sql.includes('FOR UPDATE')) {
      writes.push('lock-project');
      return [{ id: 42 }];
    }
    if (sql.includes('UPDATE websites SET project_id')) {
      writes.push('update-website');
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('set_website_project', {
    docId: 7,
    projectId: 42
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.deepEqual(writes, ['lock-project', 'update-website']);
});

test('system invite search fuzzily matches email or nickname and excludes current members', async () => {
  let searchParams;
  queryImpl = async (sql, params) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('FROM users u') && sql.includes('NOT EXISTS')) {
      searchParams = params;
      return [{ id: 'target-user', email: 'alice@example.com', nickname: 'Alice Chen' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('search_project_invite_users', {
    projectId: 42,
    query: ' Ali '
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.deepEqual(body.users, [{ userId: 'target-user', email: 'alice@example.com', nickname: 'Alice Chen' }]);
  assert.deepEqual(searchParams, ['project-owner', 'ali', 'ali', 42, 'ali']);
});

test('Feishu people search fuzzily matches directory names and returns stable open_id values', async () => {
  directoryImpl.listUsers = async () => [
    { open_id: 'ou_alice', name: 'Alice Chen', email: 'alice@example.com' },
    { open_id: 'ou_bob', name: 'Bob Li', email: 'bob@example.com' }
  ];
  queryImpl = async (sql) => {
    if (sql.includes('SELECT feishu_open_id') && sql.includes('feishu_email')) {
      return [{ feishu_open_id: 'ou_owner', feishu_tenant_key: 'tenant_a' }];
    }
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('search_feishu_project_principals', {
    projectId: 42,
    principalType: 'user',
    query: 'ice'
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.principals.length, 1);
  assert.equal(body.principals[0].name, 'Alice Chen');
  assert.equal(body.principals[0].principalKey, 'ou_alice');
});

test('a direct open_id grant ignores a different Demox account email', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM websites w')) {
      return [{ path: 'sites/private/index.html', user_id: 'project-owner', project_id: 42, website_id: 'PRIVATE1', visibility: 'private' }];
    }
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) {
      return [{ feishu_open_id: 'ou_target', feishu_tenant_key: 'tenant_a', feishu_department_ids: '[]', feishu_directory_synced_at: new Date() }];
    }
    if (sql.includes("principal_type = 'user'") && sql.includes("key_type = 'open_id'")) return [{ project_id: 42, role: 'member' }];
    if (sql.includes("principal_type = 'department'") && sql.includes('COUNT(*)')) return [{ c: 0 }];
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) return [{ id: 42, user_id: 'project-owner', project_role: null }];
    throw new Error(`Unexpected query: ${sql}`);
  };

  const response = await request('check_site_access', { label: 'private1', domain: 'demox.site' }, 'target-demox', 'totally-different@demox.example');
  const body = JSON.parse(response.body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.allowed, true);
  assert.equal(body.role, 'member');
});

test('a first-time Feishu account sees its open_id-granted project in the project list', async () => {
  let listParams;
  queryImpl = async (sql, params) => {
    if (sql.includes('SELECT id FROM projects WHERE project_key = ?')) return [];
    if (sql.includes('INSERT INTO projects')) return { affectedRows: 1 };
    if (sql.includes("SELECT id, project_key FROM projects WHERE user_id = ? AND slug = 'default'")) {
      return [{ id: 99, project_key: 'PDEFAULT1' }];
    }
    if (sql.includes('INSERT INTO project_members')) return { affectedRows: 1 };
    if (sql.includes('SELECT id, email, nickname FROM users WHERE id = ?')) {
      return [{ id: 'new-demox-account', email: 'different@demox.example', nickname: 'New user' }];
    }
    if (sql.includes('FROM project_invitations pi')) return [];
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) {
      return [{
        feishu_open_id: 'ou_target',
        feishu_tenant_key: 'tenant_a',
        feishu_department_ids: '[]',
        feishu_directory_synced_at: new Date()
      }];
    }
    if (sql.includes("principal_type = 'user'") && sql.includes("key_type = 'open_id'")) {
      return [{ project_id: 42, role: 'member' }];
    }
    if (sql.includes("principal_type = 'department'") && sql.includes('COUNT(*)')) return [{ c: 0 }];
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members pm')) {
      listParams = params;
      return [{
        id: 42,
        project_key: 'PGRANTED1',
        user_id: 'project-owner',
        name: 'Granted project',
        slug: 'granted-project',
        archived: 0,
        websites_count: 1,
        project_role: null
      }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request(
    'list_projects',
    {},
    'new-demox-account',
    'different@demox.example'
  )).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.count, 1);
  assert.equal(body.projects[0].name, 'Granted project');
  assert.equal(body.projects[0].role, 'member');
  assert.equal(listParams.includes('42'), true);
  assert.equal(listParams.includes('different@demox.example'), false);
});

test('a child-department user matches a parent department grant', async () => {
  const stale = new Date(0);
  directoryImpl.getUserDepartmentClosure = async () => ({ departmentIds: ['od-child', 'od-parent'] });
  queryImpl = async (sql, params) => {
    if (sql.includes('FROM websites w')) return [{ path: 'x', user_id: 'owner', project_id: 42, website_id: 'PRIVATE1', visibility: 'private' }];
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) {
      return [{ feishu_open_id: 'ou_child', feishu_tenant_key: 'tenant_a', feishu_department_ids: '["od-child"]', feishu_directory_synced_at: stale }];
    }
    if (sql.includes("principal_type = 'user'") && sql.includes("key_type = 'open_id'")) return [];
    if (sql.includes("principal_type = 'department'") && sql.includes('COUNT(*)')) return [{ c: 1 }];
    if (sql.includes('UPDATE users') && sql.includes('feishu_department_ids')) return { affectedRows: 1 };
    if (sql.includes("principal_type = 'department'") && sql.includes('principal_key IN')) {
      assert.deepEqual(params, ['tenant_a', 'od-child', 'od-parent']);
      return [{ project_id: 42, role: 'member' }];
    }
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) return [{ id: 42, user_id: 'owner', project_role: null }];
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('check_site_access', { label: 'private1', domain: 'demox.site' })).body);
  assert.equal(body.allowed, true);
});

test('failed directory refresh denies department access but preserves direct grants', async () => {
  directoryImpl.getUserDepartmentClosure = async () => { throw new ActualDirectoryError('no authority', 40004); };
  let includeDirectGrant = false;
  queryImpl = async (sql) => {
    if (sql.includes('FROM websites w')) return [{ path: 'x', user_id: 'owner', project_id: 42, website_id: 'PRIVATE1', visibility: 'private' }];
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) {
      return [{ feishu_open_id: 'ou_target', feishu_tenant_key: 'tenant_a', feishu_department_ids: '["od-parent"]', feishu_directory_synced_at: new Date(0) }];
    }
    if (sql.includes("principal_type = 'user'") && sql.includes("key_type = 'open_id'")) return includeDirectGrant ? [{ project_id: 42, role: 'member' }] : [];
    if (sql.includes("principal_type = 'department'") && sql.includes('COUNT(*)')) return [{ c: 1 }];
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) return includeDirectGrant ? [{ id: 42, user_id: 'owner', project_role: null }] : [];
    if (sql.includes("SELECT *, 'owner' AS project_role")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  };

  let body = JSON.parse((await request('check_site_access', { label: 'private1', domain: 'demox.site' })).body);
  assert.equal(body.allowed, false);
  includeDirectGrant = true;
  body = JSON.parse((await request('check_site_access', { label: 'private1', domain: 'demox.site' })).body);
  assert.equal(body.allowed, true);
});

test('grant creation stores resolved open_id, never the lookup or Demox email', async () => {
  let insertedParams;
  queryImpl = async (sql, params) => {
    if (sql.includes('SELECT feishu_open_id') && sql.includes('feishu_email')) {
      return [{ feishu_open_id: 'ou_owner', feishu_tenant_key: 'tenant_a' }];
    }
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('INSERT INTO project_feishu_grants')) { insertedParams = params; return { affectedRows: 1 }; }
    if (sql.includes('SELECT * FROM project_feishu_grants')) {
      return [{ id: 7, project_id: 42, principal_type: 'user', key_type: 'open_id', principal_key: 'ou_target', tenant_key: 'tenant_a', display_name: 'Feishu Person', role: 'member', created_by: 'project-owner' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('grant_project_to_feishu', {
    projectId: 42,
    principalType: 'user',
    principalKey: 'ou_target',
    displayName: 'Untrusted Name',
    role: 'member'
  }, 'project-owner', 'different@demox.example')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.grant.name, 'Feishu Person');
  assert.equal(insertedParams[3], 'ou_target');
  assert.equal(insertedParams[4], 'tenant_a');
  assert.equal(insertedParams.includes('different@demox.example'), false);
  assert.equal(insertedParams.includes('Untrusted Name'), false);
});

test('project admin cannot grant the admin role', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) return [];
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) return [{ id: 42, user_id: 'project-owner', project_role: 'admin' }];
    throw new Error(`Unexpected query: ${sql}`);
  };
  const body = JSON.parse((await request('grant_project_to_feishu', {
    projectId: 42,
    principalType: 'department',
    principalKey: 'od-engineering',
    role: 'admin'
  }, 'project-admin')).body);
  assert.equal(body.success, false);
  assert.match(body.message, /admin 只能授予 member/);
});

test('removing a grant changes active to zero immediately', async () => {
  let revoked = false;
  queryImpl = async (sql) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('SELECT role FROM project_feishu_grants')) return [{ role: 'member' }];
    if (sql.includes('UPDATE project_feishu_grants SET active = 0')) { revoked = true; return { affectedRows: 1 }; }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const body = JSON.parse((await request('remove_project_feishu_grant', { projectId: 42, grantId: 7 }, 'project-owner')).body);
  assert.equal(body.success, true);
  assert.equal(revoked, true);
});

test('GitHub people search is denied when the caller has not bound GitHub', async () => {
  queryImpl = async (sql) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('SELECT github_id, github_login FROM users WHERE id')) return [];
    throw new Error(`Unexpected query: ${sql}`);
  };
  const body = JSON.parse((await request('search_github_project_principals', {
    projectId: 42,
    query: 'alice'
  }, 'project-owner')).body);
  assert.equal(body.success, false);
  assert.match(body.message, /关联 GitHub/);
});

test('GitHub people search returns local Demox users first and remote GitHub users after', async () => {
  githubImpl.searchUsers = async () => [
    { id: '1', login: 'octocat', name: 'The Octocat', avatarUrl: 'https://example/a.png' },
    { id: '99', login: 'alice-gh', name: 'Alice GH', avatarUrl: null }
  ];
  queryImpl = async (sql) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('SELECT github_id, github_login FROM users WHERE id')) {
      return [{ github_id: '42', github_login: 'owner-gh' }];
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS project_github_grants')) return { affectedRows: 0 };
    if (sql.includes('FROM users u') && sql.includes('github_id')) {
      return [{ id: 'local-alice', email: 'alice@example.com', nickname: 'Alice Chen', github_id: '99', github_login: 'alice-gh', avatar_url: null }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('search_github_project_principals', {
    projectId: 42,
    query: 'alice'
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.principals.length, 2);
  assert.equal(body.principals[0].principalKey, '99');
  assert.equal(body.principals[0].alreadyOnDemox, true);
  assert.equal(body.principals[1].principalKey, '1');
  assert.equal(body.principals[1].githubLogin, 'octocat');
});

test('granting a GitHub user who already has a Demox account adds them as a member', async () => {
  let insertedMember;
  githubImpl.getUserById = async () => ({ id: '99', login: 'alice-gh', name: 'Alice GH', avatarUrl: null });
  queryImpl = async (sql, params) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('SELECT github_id, github_login FROM users WHERE id')) {
      return [{ github_id: '42', github_login: 'owner-gh' }];
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS project_github_grants')) return { affectedRows: 0 };
    if (sql.includes('FROM users') && sql.includes('github_id')) {
      return [{ id: 'local-alice', email: 'alice@example.com', nickname: 'Alice Chen' }];
    }
    if (sql.includes('SELECT role FROM project_members')) return [];
    if (sql.includes('INSERT INTO project_members')) {
      insertedMember = params;
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('grant_project_to_github', {
    projectId: 42,
    principalKey: '99',
    role: 'member'
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.member.userId, 'local-alice');
  assert.deepEqual(insertedMember.slice(0, 3), [42, 'local-alice', 'member']);
});

test('granting an unknown GitHub user stores a github_id grant', async () => {
  let insertedParams;
  githubImpl.getUserById = async () => ({ id: '1', login: 'octocat', name: 'The Octocat', avatarUrl: 'https://example/a.png' });
  queryImpl = async (sql, params) => {
    const access = ownerAccessQueries(sql);
    if (access !== null) return access;
    if (sql.includes('SELECT github_id, github_login FROM users WHERE id')) {
      return [{ github_id: '42', github_login: 'owner-gh' }];
    }
    if (sql.includes('CREATE TABLE IF NOT EXISTS project_github_grants')) return { affectedRows: 0 };
    if (sql.includes('FROM users') && sql.includes('github_id')) return [];
    if (sql.includes('INSERT INTO project_github_grants')) {
      insertedParams = params;
      return { affectedRows: 1 };
    }
    if (sql.includes('SELECT * FROM project_github_grants')) {
      return [{ id: 8, project_id: 42, principal_type: 'user', key_type: 'github_id', principal_key: '1', github_login: 'octocat', display_name: 'The Octocat', role: 'admin', created_by: 'project-owner' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('grant_project_to_github', {
    projectId: 42,
    principalKey: '1',
    role: 'admin'
  }, 'project-owner')).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.grant.principalKey, '1');
  assert.equal(body.grant.githubLogin, 'octocat');
  assert.equal(insertedParams[1], '1');
  assert.equal(insertedParams[5], 'admin');
});

test('a GitHub grant lets the matching github_id access a private project site', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM websites w')) {
      return [{ path: 'sites/private/index.html', user_id: 'project-owner', project_id: 42, website_id: 'PRIVATE1', visibility: 'private' }];
    }
    if (sql.includes('FROM user_roles')) return [];
    if (sql.includes('CREATE TABLE IF NOT EXISTS project_github_grants')) return { affectedRows: 0 };
    // 热路径一次拉飞书+GitHub 身份；缺列时才拆成两条。
    if (sql.includes('FROM users WHERE id') && sql.includes('github_id') && sql.includes('feishu_open_id')) {
      return [{ github_id: '1', github_login: 'octocat', feishu_open_id: null }];
    }
    if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) return [];
    if (sql.includes('SELECT github_id') && sql.includes('FROM users WHERE id')) {
      return [{ github_id: '1', github_login: 'octocat' }];
    }
    if (sql.includes('FROM project_github_grants') && sql.includes("key_type = 'github_id'")) {
      return [{ project_id: 42, role: 'member' }];
    }
    if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) {
      return [{ id: 42, user_id: 'project-owner', project_role: null }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('check_site_access', { label: 'private1', domain: 'demox.site' }, 'github-user')).body);
  assert.equal(body.allowed, true);
});

test('pro and admin roles can configure whether a site hides the watermark', async () => {
  for (const role of ['pro', 'admin']) {
    let updatedParams = null;
    queryImpl = async (sql, params) => {
      if (sql.includes('information_schema.COLUMNS') && sql.includes('hide_watermark')) {
        return [{ COLUMN_NAME: 'hide_watermark' }];
      }
      if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
        return [{ id: 7, user_id: `watermark-${role}`, hide_watermark: 0 }];
      }
      if (sql.includes('FROM user_roles')) return [{ roles: [role, 'user'] }];
      if (sql.includes('UPDATE websites SET hide_watermark')) {
        updatedParams = params;
        return { affectedRows: 1 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    };

    const body = JSON.parse((await request(
      'update_watermark',
      { docId: 7, hideWatermark: true },
      `watermark-${role}`
    )).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.hideWatermark, true);
    assert.deepEqual(updatedParams, [1, 7]);
  }
});

test('roles other than pro and admin cannot view site analytics', async () => {
  let statsQueried = false;
  queryImpl = async (sql) => {
    if (sql.includes('SELECT * FROM websites WHERE website_id = ?')) {
      return [{ id: 9, website_id: 'ANALYTICS1', user_id: 'analytics-basic' }];
    }
    if (sql.includes('FROM user_roles')) return [{ roles: ['user'] }];
    if (sql.includes('FROM site_path_daily_stats') || sql.includes('FROM site_daily_stats') || sql.includes('FROM site_access_logs')) {
      statsQueried = true;
      return [];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const statsBody = JSON.parse((await request(
    'get_site_stats',
    { websiteId: 'ANALYTICS1' },
    'analytics-basic'
  )).body);
  assert.equal(statsBody.success, false, JSON.stringify(statsBody));
  assert.equal(statsBody.code, 'ANALYTICS_ROLE_REQUIRED');

  const logsBody = JSON.parse((await request(
    'get_site_access_logs',
    { websiteId: 'ANALYTICS1' },
    'analytics-basic'
  )).body);
  assert.equal(logsBody.success, false, JSON.stringify(logsBody));
  assert.equal(logsBody.code, 'ANALYTICS_ROLE_REQUIRED');
  assert.equal(statsQueried, false);
});

test('pro and admin roles can request site analytics', async () => {
  for (const role of ['pro', 'admin']) {
    queryImpl = async (sql) => {
      if (sql.includes('SELECT * FROM websites WHERE website_id = ?')) {
        return [{ id: 10, website_id: 'ANALYTICS2', user_id: `analytics-${role}` }];
      }
      if (sql.includes('FROM user_roles')) return [{ roles: [role, 'user'] }];
      if (
        sql.includes('FROM site_path_daily_stats') ||
        sql.includes('FROM site_daily_stats') ||
        sql.includes('FROM site_referrer_daily_stats') ||
        sql.includes('FROM site_country_daily_stats') ||
        sql.includes('FROM site_province_daily_stats')
      ) {
        return [];
      }
      throw new Error(`Unexpected query: ${sql}`);
    };

    const body = JSON.parse((await request(
      'get_site_stats',
      { websiteId: 'ANALYTICS2' },
      `analytics-${role}`
    )).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.websiteId, 'ANALYTICS2');
  }
});

test('expired pro cannot request site analytics', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('SELECT * FROM websites WHERE website_id = ?')) {
      return [{ id: 11, website_id: 'ANALYTICS3', user_id: 'expired-pro' }];
    }
    if (sql.includes('FROM user_roles')) {
      return [{ roles: ['pro', 'user'], pro_expires_at: '2020-01-01T00:00:00Z' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request(
    'get_site_stats',
    { websiteId: 'ANALYTICS3' },
    'expired-pro'
  )).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'ANALYTICS_ROLE_REQUIRED');
});

test('roles other than pro and admin cannot update SEO', async () => {
  let updateAttempted = false;
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS') && sql.includes("COLUMN_NAME IN ('seo_title'")) {
      return [
        { COLUMN_NAME: 'seo_title' },
        { COLUMN_NAME: 'seo_description' },
        { COLUMN_NAME: 'og_image' }
      ];
    }
    if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
      return [{ id: 11, user_id: 'seo-basic', website_id: 'SEO1' }];
    }
    if (sql.includes('FROM user_roles')) return [{ roles: ['user'] }];
    if (sql.includes('UPDATE websites SET seo_title')) {
      updateAttempted = true;
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request(
    'update_seo',
    { docId: 11, seoTitle: 'New title' },
    'seo-basic'
  )).body);
  assert.equal(body.success, false, JSON.stringify(body));
  assert.equal(body.code, 'SEO_ROLE_REQUIRED');
  assert.equal(updateAttempted, false);
});

test('roles other than pro and admin cannot configure the watermark', async () => {
  let updateAttempted = false;
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS') && sql.includes('hide_watermark')) {
      return [{ COLUMN_NAME: 'hide_watermark' }];
    }
    if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
      return [{ id: 8, user_id: 'watermark-basic', hide_watermark: 0 }];
    }
    if (sql.includes('FROM user_roles')) return [{ roles: ['user'] }];
    if (sql.includes('UPDATE websites SET hide_watermark')) {
      updateAttempted = true;
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  for (const hideWatermark of [true, false]) {
    const body = JSON.parse((await request(
      'update_watermark',
      { docId: 8, hideWatermark },
      'watermark-basic'
    )).body);
    assert.equal(body.success, false, JSON.stringify(body));
    assert.equal(body.code, 'WATERMARK_ROLE_REQUIRED');
  }
  assert.equal(updateAttempted, false);
});

test('public site resolution exposes the persisted watermark preference to the edge', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('information_schema.COLUMNS') && sql.includes("COLUMN_NAME IN ('seo_title'")) {
      return [
        { COLUMN_NAME: 'seo_title' },
        { COLUMN_NAME: 'seo_description' },
        { COLUMN_NAME: 'og_image' }
      ];
    }
    if (sql.includes('FROM websites w') && sql.includes('hide_watermark')) {
      return [{
        path: 'sites/watermark/index.html',
        user_id: 'watermark-pro',
        project_id: null,
        website_id: 'WATERMARK1',
        site_name: 'Watermark site',
        seo_title: 'Share title',
        seo_description: 'Share desc',
        og_image: 'https://cdn.example/og.png',
        visibility: 'public',
        hide_watermark: 1,
        origin_host: 'sites.demox.site'
      }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const body = JSON.parse((await request('resolve_subdomain', {
    subdomain: 'watermark1',
    domain: 'demox.site'
  })).body);
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.websiteId, 'WATERMARK1');
  assert.equal(body.hideWatermark, true);
  assert.deepEqual(body.seo, {
    title: 'Share title',
    description: 'Share desc',
    ogImage: 'https://cdn.example/og.png'
  });
});

const dns = require('dns');
const originalResolveCname = dns.promises.resolveCname;

function customDomainFixtureQueries(sql, extras = {}) {
  if (sql.includes('CREATE TABLE IF NOT EXISTS custom_domains') || sql.includes('CREATE TABLE IF NOT EXISTS custom_domain_routes')) {
    return { affectedRows: 0 };
  }
  if (sql.includes('FROM user_roles')) return extras.roles || [];
  if (sql.includes('SELECT feishu_open_id') && sql.includes('FROM users WHERE id')) return [];
  if (sql.includes('FROM project_github_grants') || sql.includes('FROM project_feishu_grants')) return [];
  if (sql.includes('github_id') && sql.includes('FROM users WHERE id')) return [];
  if (sql.includes('FROM projects p') && sql.includes('LEFT JOIN project_members')) {
    return [{
      id: 42,
      user_id: extras.ownerId || 'project-owner',
      project_role: extras.role || 'owner',
      archived: 0
    }];
  }
  if (sql.includes('FROM projects') && sql.includes('user_id =')) {
    return [{ id: 42, user_id: extras.ownerId || 'project-owner', project_role: 'owner', archived: 0 }];
  }
  if (sql.includes('SELECT id FROM projects WHERE id = ? AND archived = 0')) return [{ id: 42 }];
  if (sql.includes('information_schema.COLUMNS')) {
    if (sql.includes("TABLE_NAME = 'custom_domains'") && sql.includes("COLUMN_NAME = 'website_id'")) return [];
    if (sql.includes('hide_watermark')) return [{ COLUMN_NAME: 'hide_watermark' }];
    return [{ COLUMN_NAME: 'seo_title' }, { COLUMN_NAME: 'seo_description' }, { COLUMN_NAME: 'og_image' }];
  }
  return extras.fallback ? extras.fallback(sql) : null;
}

const projectDomainRow = {
  id: 17,
  project_id: 42,
  hostname: 'demox.aigc.sx.cn',
  status: 'pending',
  created_by: 'project-owner',
  verified_at: null,
  created_at: '2026-08-31T00:00:00Z'
};

function siteResolveRow(websiteId, path) {
  return {
    path,
    user_id: 'project-owner',
    project_id: 42,
    website_id: websiteId,
    subdomain: null,
    site_name: websiteId,
    seo_title: null,
    seo_description: null,
    og_image: null,
    subdomain_domain: 'demox.site',
    visibility: 'public',
    hide_watermark: 0,
    origin_host: 'sites.demox.site'
  };
}

test('issue_site_ticket mints a one-hour host-bound ticket and check_site_access accepts only that ticket', async () => {
  const site = {
    path: 'sites/private/index.html',
    user_id: 'owner-1',
    project_id: 42,
    website_id: 'BOTCAMP1',
    visibility: 'private'
  };
  let current = site;
  queryImpl = async (sql) => {
    if (sql.includes('FROM websites w')) return [current];
    throw new Error(`Unexpected query: ${sql}`);
  };
  const account = sign({ userId: 'owner-1', email: 'owner@demox.example' });
  const issued = JSON.parse((await main({
    path: '/check-site-access',
    httpMethod: 'POST',
    headers: {},
    body: {
      action: 'issue_site_ticket',
      token: account,
      label: 'botcamp',
      domain: 'demox.site',
      host: 'botcamp.demox.site'
    }
  })).body);
  assert.equal(issued.success, true, JSON.stringify(issued));
  assert.equal(issued.allowed, true);
  assert.equal(issued.role, 'owner');
  assert.equal(issued.maxAge, 3600);
  assert.notEqual(issued.ticket, account);
  const claims = JSON.parse(Buffer.from(issued.ticket.split('.')[1], 'base64url').toString());
  assert.equal(claims.purpose, 'site_access');
  assert.equal(claims.userId, 'owner-1');
  assert.equal(claims.websiteId, 'BOTCAMP1');
  assert.equal(claims.host, 'botcamp.demox.site');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.equal(claims.email, undefined);

  const allowed = JSON.parse((await main({
    path: '/check-site-access',
    httpMethod: 'POST',
    headers: {},
    body: { action: 'check_site_access', token: issued.ticket, label: 'botcamp', domain: 'demox.site' }
  })).body);
  assert.equal(allowed.allowed, true, JSON.stringify(allowed));
  assert.equal(allowed.role, 'owner');
  assert.equal(allowed.cookieScope, undefined);

  const otherHost = JSON.parse((await main({
    path: '/check-site-access',
    httpMethod: 'POST',
    headers: {},
    body: { action: 'check_site_access', token: issued.ticket, label: 'other', domain: 'demox.site' }
  })).body);
  assert.equal(otherHost.allowed, false);
  assert.equal(otherHost.reason, 'site_ticket_mismatch');

  current = { ...site, website_id: 'OTHER1' };
  const otherSite = JSON.parse((await main({
    path: '/check-site-access',
    httpMethod: 'POST',
    headers: {},
    body: { action: 'check_site_access', token: issued.ticket, label: 'botcamp', domain: 'demox.site' }
  })).body);
  assert.equal(otherSite.allowed, false);
  assert.equal(otherSite.reason, 'site_ticket_mismatch');

  const listed = await main({
    path: '/website/list',
    httpMethod: 'POST',
    headers: { Authorization: `Bearer ${issued.ticket}` },
    body: { action: 'list' }
  });
  assert.equal(listed.statusCode, 401);
  assert.equal(JSON.parse(listed.body).error, '未登录或token已过期');
});

test('issue_site_ticket refuses custom domains, www, and a site ticket used as the account', async () => {
  let queried = false;
  queryImpl = async () => {
    queried = true;
    throw new Error('these hosts must not hit the database');
  };
  const account = sign({ userId: 'owner-1' });
  for (const body of [
    { host: 'www.example.co.uk', token: account },
    { label: 'www', domain: 'demox.site', token: account },
    { host: 'github.io', token: account }
  ]) {
    const refused = JSON.parse((await main({
      path: '/check-site-access',
      httpMethod: 'POST',
      headers: {},
      body: { action: 'issue_site_ticket', ...body }
    })).body);
    assert.equal(refused.allowed, false, JSON.stringify(body) + JSON.stringify(refused));
    assert.equal(refused.ticket, undefined);
    assert.equal(queried, false);
  }

  queryImpl = async (sql) => {
    if (sql.includes('FROM websites w')) {
      return [{ path: 'x', user_id: 'owner-1', project_id: 42, website_id: 'BOTCAMP1', visibility: 'private' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const ticket = sign({
    purpose: 'site_access',
    userId: 'owner-1',
    websiteId: 'BOTCAMP1',
    host: 'botcamp.demox.site'
  }, 3600);
  const replay = JSON.parse((await main({
    path: '/check-site-access',
    httpMethod: 'POST',
    headers: {},
    body: { action: 'issue_site_ticket', token: ticket, label: 'botcamp', domain: 'demox.site' }
  })).body);
  assert.equal(replay.allowed, false);
  assert.equal(replay.loginRequired, true);
  assert.equal(replay.ticket, undefined);
});

test('check_site_access refuses public-suffix hosts with cookieScope refuse before any database lookup', async () => {
  let queried = false;
  queryImpl = async () => {
    queried = true;
    throw new Error('public suffix must not hit the database');
  };
  for (const host of ['github.io', 'co.uk', 'com.cn']) {
    const body = JSON.parse((await request('check_site_access', { host })).body);
    assert.equal(body.success, true, host + ' ' + JSON.stringify(body));
    assert.equal(body.allowed, false, host);
    assert.equal(body.cookieScope, 'refuse', host);
    assert.equal(body.reason, 'public_suffix', host);
    assert.equal(queried, false, host);
  }
});

test('project custom domain belongs to the project and can route root plus a subdomain', async () => {
  const insertedDomains = [];
  const insertedRoutes = [];
  dns.promises.resolveCname = async () => {
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  queryImpl = async (sql, params) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM websites WHERE website_id = ?')) {
      return [{
        id: params[0] === 'SUBSITE1' ? 10 : 9,
        user_id: 'project-owner',
        website_id: params[0],
        project_id: 42,
        name: params[0] === 'SUBSITE1' ? 'Sub site' : 'Demox site'
      }];
    }
    if (sql.includes('FROM custom_domains') && sql.includes('LIKE CONCAT')) return [];
    if (sql.includes('INSERT INTO custom_domains')) {
      insertedDomains.push(params);
      return { insertId: 17, affectedRows: 1 };
    }
    if (sql.includes('SELECT id FROM custom_domain_routes')) return [];
    if (sql.includes('INSERT INTO custom_domain_routes')) {
      insertedRoutes.push(params);
      return { insertId: insertedRoutes.length, affectedRows: 1 };
    }
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) return [{ ...projectDomainRow }];
    if (sql.includes('FROM custom_domain_routes r')) {
      return insertedRoutes.map((route, index) => ({
        id: index + 1,
        label: route[1],
        website_id: route[2],
        created_at: '2026-08-31T00:00:00Z',
        website_public_id: route[2] === 10 ? 'SUBSITE1' : 'SITEOK01',
        website_name: route[2] === 10 ? 'Sub site' : 'Demox site'
      }));
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  try {
    const rejected = JSON.parse((await request('add_project_custom_domain', {
      projectId: 42,
      hostname: 'hello.demox.site',
      websiteId: 'SITEOK01'
    }, 'project-owner')).body);
    assert.equal(rejected.success, false, JSON.stringify(rejected));
    assert.equal(rejected.reason, 'official');

    for (const hostname of ['github.io', 'co.uk', 'com.cn']) {
      const publicSuffix = JSON.parse((await request('add_project_custom_domain', {
        projectId: 42,
        hostname,
        websiteId: 'SITEOK01'
      }, 'project-owner')).body);
      assert.equal(publicSuffix.success, false, hostname + ' ' + JSON.stringify(publicSuffix));
      assert.equal(publicSuffix.reason, 'public_suffix', hostname);
    }

    const added = JSON.parse((await request('add_project_custom_domain', {
      projectId: 42,
      hostname: 'https://Demox.Aigc.sx.cn/path',
      websiteId: 'SITEOK01'
    }, 'project-owner')).body);
    assert.equal(added.success, true, JSON.stringify(added));
    assert.equal(added.domain.hostname, 'demox.aigc.sx.cn');
    assert.equal(added.domain.defaultWebsiteId, 'SITEOK01');
    assert.equal(added.domain.cnameHost, 'demox');
    assert.equal(added.domain.wildcardHost, '*.demox');
    assert.equal(insertedDomains[0][1], 'demox.aigc.sx.cn');
    assert.equal(insertedRoutes[0][1], '');

    const routed = JSON.parse((await request('set_project_custom_domain_route', {
      projectId: 42,
      domainId: 17,
      label: 'subsite',
      websiteId: 'SUBSITE1'
    }, 'project-owner')).body);
    assert.equal(routed.success, true, JSON.stringify(routed));
    assert.equal(routed.route.hostname, 'subsite.demox.aigc.sx.cn');
    assert.equal(routed.route.websiteId, 'SUBSITE1');
    assert.equal(insertedRoutes[1][1], 'subsite');
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});

test('project custom domain list and public resolve use root and subdomain routes', async () => {
  queryImpl = async (sql, params = []) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE project_id = ?')) return [{ ...projectDomainRow }];
    if (sql.includes('FROM custom_domain_routes r') && sql.includes('r.custom_domain_id = ?')) {
      return [
        { id: 1, label: '', website_id: 9, website_public_id: 'SITEOK01', website_name: 'Demox site' },
        { id: 2, label: 'subsite', website_id: 10, website_public_id: 'SUBSITE1', website_name: 'Sub site' }
      ];
    }
    // 公开解析把根域与 label.suffix 合成一条 SQL；按 host 参数回结果。
    if (sql.includes('FROM custom_domains cd') && sql.includes('JOIN custom_domain_routes r')) {
      const host = params.find((p) => String(p).includes('aigc.sx.cn')) || params[params.length - 1];
      if (host === 'subsite.demox.aigc.sx.cn') {
        return [siteResolveRow('SUBSITE1', 'sites/42/SUBSITE1/dist')];
      }
      if (host === 'demox.aigc.sx.cn') {
        return [siteResolveRow('SITEOK01', 'sites/42/SITEOK01/dist')];
      }
      return [];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const listed = JSON.parse((await request('list_project_custom_domains', {
    projectId: 42
  }, 'project-owner')).body);
  assert.equal(listed.success, true, JSON.stringify(listed));
  assert.equal(listed.domains[0].hostname, 'demox.aigc.sx.cn');
  assert.equal(listed.domains[0].routes.length, 2);
  assert.equal(listed.domains[0].routes[1].hostname, 'subsite.demox.aigc.sx.cn');

  const root = JSON.parse((await request('resolve_subdomain', { host: 'demox.aigc.sx.cn' })).body);
  assert.equal(root.success, true, JSON.stringify(root));
  assert.equal(root.websiteId, 'SITEOK01');

  const sub = JSON.parse((await request('resolve_subdomain', { host: 'subsite.demox.aigc.sx.cn' })).body);
  assert.equal(sub.success, true, JSON.stringify(sub));
  assert.equal(sub.websiteId, 'SUBSITE1');
  assert.equal(sub.path, 'sites/42/SUBSITE1/dist');
});

test('website list exposes custom hosts for the site card links', async () => {
  queryImpl = async (sql) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('FROM websites w') && sql.includes('LEFT JOIN projects p')) {
      return [{
        id: 9,
        user_id: 'project-owner',
        website_id: 'SITEOK01',
        project_id: 42,
        name: 'Demox site',
        subdomain: null,
        subdomain_domain: 'demox.site',
        visibility: 'public',
        hide_watermark: 0
      }];
    }
    if (sql.includes('JOIN custom_domains cd') && sql.includes('custom_domain_routes r')) {
      return [{ numeric_id: 9, root_hostname: 'demox.aigc.sx.cn', label: '' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  const listed = JSON.parse((await request('list', {}, 'project-owner')).body);
  assert.equal(listed.success, true, JSON.stringify(listed));
  assert.deepEqual(listed.websites[0].customHosts, ['demox.aigc.sx.cn']);
  assert.equal(listed.websites[0].url, 'https://demox.aigc.sx.cn/');
});

test('project custom domain verify rejects CNAME to an official demox.site host', async () => {
  dns.promises.resolveCname = async (hostname) => {
    if (hostname === 'markdown.frostplume.top') return ['podfwngc.demox.site.'];
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  queryImpl = async (sql) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) {
      return [{ ...projectDomainRow, hostname: 'markdown.frostplume.top', status: 'pending' }];
    }
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains') && sql.includes('SET status = ?')) return { affectedRows: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };

  try {
    const body = JSON.parse((await request('verify_project_custom_domain', {
      projectId: 42,
      domainId: 17
    }, 'project-owner')).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.domain.status, 'pending');
    assert.match(body.message, /customers\.demox\.site/);
    assert.match(body.message, /不能指向/);
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});

test('project custom domain verify marks active when CNAME hits the shared entrance', async () => {
  dns.promises.resolveCname = async (hostname) => {
    if (hostname === 'demox.aigc.sx.cn') return ['customers.demox.site.'];
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  const updates = [];
  queryImpl = async (sql, params) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) return [{ ...projectDomainRow }];
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains') && sql.includes('SET status = ?')) {
      updates.push(params);
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };

  try {
    const body = JSON.parse((await request('verify_project_custom_domain', {
      projectId: 42,
      domainId: 17
    }, 'project-owner')).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.domain.status, 'active');
    assert.deepEqual(body.domain.cnameChain, ['customers.demox.site']);
    assert.equal(updates[0][0], 'active');
    assert.match(body.message, /可访问/);
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});

test('project custom domain stays pending when the shared CNAME target is not the gateway', async () => {
  dns.promises.resolveCname = async (hostname) => {
    if (hostname === 'demox.aigc.sx.cn') return ['customers.demox.site.'];
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  setCustomDomainRuntime({
    probeIcpHttp: async () => ({ ok: true, status: 301, location: '', server: 'nginx' }),
    probeIcpTls: async () => ({ handshake: true }),
    lookupNameservers: async () => [],
    lookupGatewayAddresses: async () => ['1.1.1.1'],
    probeHttps: async () => ({ ok: true, status: 200 }),
    provision: async () => ({ ok: true })
  });
  queryImpl = async (sql) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) return [{ ...projectDomainRow }];
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains') && sql.includes('SET status = ?')) return { affectedRows: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };
  try {
    const body = JSON.parse((await request('verify_project_custom_domain', {
      projectId: 42,
      domainId: 17
    }, 'project-owner')).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.domain.status, 'pending');
    assert.match(body.message, /网关/);
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});

test('project custom domain stays pending until HTTPS actually serves the site', async () => {
  dns.promises.resolveCname = async (hostname) => {
    if (hostname === 'demox.aigc.sx.cn') return ['customers.demox.site.'];
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  setCustomDomainRuntime({
    probeIcpHttp: async () => ({ ok: true, status: 301, location: '', server: 'nginx' }),
    probeIcpTls: async () => ({ handshake: true }),
    lookupNameservers: async () => [],
    lookupGatewayAddresses: async () => ['119.91.123.2'],
    lookupHostAddresses: async () => [],
    probeHttps: async () => ({ ok: false, reason: 'teapot', status: 418 }),
    provision: async () => ({ ok: true })
  });
  queryImpl = async (sql) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) return [{ ...projectDomainRow }];
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains') && sql.includes('SET status = ?')) return { affectedRows: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };
  try {
    const body = JSON.parse((await request('verify_project_custom_domain', {
      projectId: 42,
      domainId: 17
    }, 'project-owner')).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.equal(body.domain.status, 'pending');
    assert.match(body.message, /签发证书/);
    assert.match(body.message, /不用点，也不用改 DNS/);
    assert.doesNotMatch(body.message, /2–5 分钟/);
    assert.equal(body.domain.checkStep, 'cert');
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});


function verifyFixture(hostname) {
  return async (sql) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) {
      return [{ ...projectDomainRow, hostname, status: 'pending' }];
    }
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains') && sql.includes('SET status = ?')) return { affectedRows: 1 };
    throw new Error(`Unexpected query: ${sql}`);
  };
}

async function verifyWith({ hostname, cname = {}, addresses = [], nameservers = [], probe = { ok: true, status: 200 }, icpHttp = { ok: true, status: 301, location: 'https://x/', server: 'nginx' }, icpTls = () => ({ handshake: true }) }) {
  dns.promises.resolveCname = async (name) => {
    if (cname[name]) return [cname[name]];
    throw Object.assign(new Error('queryCname ENODATA'), { code: 'ENODATA' });
  };
  setCustomDomainRuntime({
    lookupGatewayAddresses: async () => ['119.91.123.2'],
    lookupHostAddresses: async () => addresses,
    lookupNameservers: async () => nameservers,
    probeIcpHttp: async () => icpHttp,
    probeIcpTls: async (servername) => icpTls(servername),
    probeHttps: async () => probe,
    provision: async () => ({ ok: true })
  });
  queryImpl = verifyFixture(hostname);
  try {
    return JSON.parse((await request('verify_project_custom_domain', { projectId: 42, domainId: 17 }, 'project-owner')).body);
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
}

test('custom domain verify names Cloudflare proxy as the DNS blocker', async () => {
  const body = await verifyWith({ hostname: 'zgyy.example.cn', addresses: ['172.67.215.249', '104.21.91.111'] });
  assert.equal(body.success, true, JSON.stringify(body));
  assert.equal(body.domain.status, 'pending');
  assert.equal(body.domain.checkStep, 'dns');
  assert.equal(body.domain.dnsReason, 'cloudflare_proxy');
  assert.match(body.message, /Cloudflare/);
  assert.match(body.message, /橙色云点成灰色（仅 DNS）/);
  assert.match(body.message, /名称 zgyy，内容 customers\.demox\.site/);
});

test('custom domain verify accepts an A record that points at the gateway (apex / flattened CNAME)', async () => {
  const body = await verifyWith({ hostname: 'example.cn', addresses: ['119.91.123.2'] });
  assert.equal(body.domain.status, 'active', JSON.stringify(body));
  assert.equal(body.domain.dnsVia, 'a');
  assert.equal(body.domain.checkStep, 'active');
});

test('custom domain verify points out a wrong A record', async () => {
  const body = await verifyWith({ hostname: 'www.example.cn', addresses: ['1.2.3.4'] });
  assert.equal(body.domain.checkStep, 'dns');
  assert.equal(body.domain.dnsReason, 'other_ip');
  assert.match(body.message, /1\.2\.3\.4/);
});

test('custom domain verify points out a CNAME to some other host', async () => {
  const body = await verifyWith({ hostname: 'www.example.cn', cname: { 'www.example.cn': 'example.github.io.' } });
  assert.equal(body.domain.dnsReason, 'other_cname');
  assert.match(body.message, /example\.github\.io/);
});

test('custom domain verify with no record says how long DNS usually takes', async () => {
  const body = await verifyWith({ hostname: 'www.example.cn' });
  assert.equal(body.domain.checkStep, 'dns');
  assert.equal(body.domain.dnsReason, 'no_record');
  assert.match(body.message, /1–10 分钟/);
});


test('custom domain instructions: subdomain gets CNAME with the full host part', async () => {
  const body = await verifyWith({ hostname: 'a.b.example.com.cn' });
  assert.equal(body.domain.recordType, 'CNAME');
  assert.equal(body.domain.recordName, 'a.b');
  assert.equal(body.domain.cnameHost, 'a.b');
  assert.equal(body.domain.apex, false);
  assert.match(body.message, /CNAME a\.b 指向 customers\.demox\.site/);
});

test('custom domain instructions: apex (public-suffix aware) gets CNAME @, A record only as fallback', async () => {
  const body = await verifyWith({ hostname: 'example.com.cn', nameservers: ['dns23.hichina.com'] });
  assert.equal(body.domain.apex, true);
  assert.equal(body.domain.recordType, 'CNAME');
  assert.equal(body.domain.recordName, '@');
  assert.equal(body.domain.recordValue, 'customers.demox.site');
  assert.equal(body.domain.fallbackRecordType, 'A');
  assert.equal(body.domain.fallbackRecordValue, '119.91.123.2');
  assert.match(body.message, /CNAME @ 指向 customers\.demox\.site/);
  assert.doesNotMatch(body.message, /A 记录/);
});

test('custom domain instructions: subdomain has no A-record fallback', async () => {
  const body = await verifyWith({ hostname: 'www.example.com.cn', nameservers: ['dns23.hichina.com'] });
  assert.equal(body.domain.recordType, 'CNAME');
  assert.equal(body.domain.fallbackRecordType, null);
  assert.equal(body.domain.fallbackRecordValue, null);
});

test('custom domain verify: apex already configured with an A record to the gateway still goes live', async () => {
  const body = await verifyWith({ hostname: 'example.com.cn', nameservers: ['dns23.hichina.com'], addresses: ['119.91.123.2'] });
  assert.equal(body.domain.status, 'active', JSON.stringify(body));
  assert.equal(body.domain.dnsVia, 'a');
  assert.equal(body.domain.checkStep, 'active');
  assert.equal(body.domain.recordType, 'CNAME');
});

test('custom domain instructions: apex on Cloudflare DNS still gets CNAME (flattened)', async () => {
  const body = await verifyWith({ hostname: 'example.cn', nameservers: ['rosalyn.ns.cloudflare.com', 'terry.ns.cloudflare.com'] });
  assert.equal(body.domain.apex, true);
  assert.equal(body.domain.recordType, 'CNAME');
  assert.equal(body.domain.recordName, '@');
  assert.equal(body.domain.dnsProvider, 'cloudflare');
  assert.equal(body.domain.fallbackRecordType, null);
});


test('ICP: Tencent webblock redirect on port 80 means not filed, regardless of DNS', async () => {
  const body = await verifyWith({
    hostname: 'test.unfiled.example',
    cname: { 'test.unfiled.example': 'customers.demox.site.' },
    icpHttp: { ok: true, status: 302, location: 'https://dnspod.qcloud.com/static/webblock.html?d=test.unfiled.example', server: '' }
  });
  assert.equal(body.domain.status, 'pending');
  assert.equal(body.domain.checkStep, 'icp');
  assert.equal(body.domain.icpStatus, 'unfiled');
  assert.match(body.message, /还没备案/);
});

test('ICP: 443 reset only counts when the control SNI handshakes', async () => {
  const blocked = await verifyWith({
    hostname: 'test.unfiled.example',
    icpHttp: { ok: false, reason: 'timeout' },
    icpTls: (sni) => (sni === 'customers.demox.site' ? { handshake: true } : { handshake: false, reason: 'ECONNRESET' })
  });
  assert.equal(blocked.domain.checkStep, 'icp');
  assert.equal(blocked.domain.icpSignal, 'tls_reset');

  const unknown = await verifyWith({
    hostname: 'www.filed.example',
    cname: { 'www.filed.example': 'customers.demox.site.' },
    icpHttp: { ok: false, reason: 'timeout' },
    icpTls: () => ({ handshake: false, reason: 'ECONNRESET' })
  });
  assert.notEqual(unknown.domain.checkStep, 'icp');
  assert.equal(unknown.domain.icpStatus, 'unknown');
  assert.equal(unknown.domain.status, 'active');
});

test('ICP: a normal gateway response (even a redirect elsewhere) is never treated as unfiled', async () => {
  const body = await verifyWith({
    hostname: 'www.filed.example',
    cname: { 'www.filed.example': 'customers.demox.site.' },
    icpHttp: { ok: true, status: 301, location: 'https://www.filed.example/', server: 'nginx/1.28.3' }
  });
  assert.equal(body.domain.icpStatus, 'filed');
  assert.equal(body.domain.status, 'active');
});


test('ICP: an already-active domain is not downgraded when port 80 starts getting blocked', async () => {
  dns.promises.resolveCname = async (name) => (name === 'old.unfiled.example' ? ['customers.demox.site.'] : Promise.reject(Object.assign(new Error('x'), { code: 'ENODATA' })));
  setCustomDomainRuntime({
    probeIcpHttp: async () => ({ ok: true, status: 302, location: 'https://dnspod.qcloud.com/static/webblock.html', server: '' }),
    probeIcpTls: async () => ({ handshake: true }),
    lookupNameservers: async () => [],
    lookupGatewayAddresses: async () => ['119.91.123.2'],
    lookupHostAddresses: async () => [],
    probeHttps: async () => ({ ok: true, status: 200 }),
    provision: async () => ({ ok: true })
  });
  const updates = [];
  queryImpl = async (sql, params) => {
    const shared = customDomainFixtureQueries(sql);
    if (shared) return shared;
    if (sql.includes('SELECT * FROM custom_domains WHERE') && sql.includes('id = ?')) {
      return [{ ...projectDomainRow, hostname: 'old.unfiled.example', status: 'active', verified_at: new Date() }];
    }
    if (sql.includes('FROM custom_domain_routes r')) return [];
    if (sql.includes('UPDATE custom_domains')) { updates.push(params); return { affectedRows: 1 }; }
    throw new Error(`Unexpected query: ${sql}`);
  };
  try {
    const body = JSON.parse((await request('verify_project_custom_domain', { projectId: 42, domainId: 17 }, 'project-owner')).body);
    assert.equal(body.domain.status, 'active');
    assert.equal(body.domain.icpStatus, 'unfiled');
    assert.notEqual(body.domain.checkStep, 'icp');
    assert.equal(updates.length, 0);
  } finally {
    dns.promises.resolveCname = originalResolveCname;
  }
});


const { buildOriginPurgeTargets, websiteStoragePrefix, websitePrefixFromTarget, staleObjectKeys } = require('./index.js');

test('buildOriginPurgeTargets includes origin prefix for edge fetch', () => {
  const targets = buildOriginPurgeTargets({
    originHost: 'sites.demox.site',
    originPath: 'sites/42/EPX2UU43/dist',
    ownerId: 42,
    websiteId: 'EPX2UU43'
  });
  assert.ok(targets.includes('https://sites.demox.site/sites/42/EPX2UU43/'));
  assert.ok(targets.includes('https://sites.demox.site/sites/42/EPX2UU43/dist/'));
});

test('buildOriginPurgeTargets rejects unsafe origin paths', () => {
  const targets = buildOriginPurgeTargets({
    originHost: 'sites.demox.site',
    originPath: 'sites/42/../etc',
    ownerId: '',
    websiteId: ''
  });
  assert.deepEqual(targets, []);
});

test('websiteStoragePrefix rejects empty or path-like ids', () => {
  assert.equal(websiteStoragePrefix('42', 'EPX2UU43'), 'sites/42/EPX2UU43/');
  assert.equal(websiteStoragePrefix('', 'EPX2UU43'), '');
  assert.equal(websiteStoragePrefix('42', ''), '');
  assert.equal(websiteStoragePrefix('42/../x', 'EPX2UU43'), '');
  assert.equal(websiteStoragePrefix('42', 'EPX/2'), '');
});

test('websitePrefixFromTarget keeps only the website root', () => {
  assert.equal(websitePrefixFromTarget('sites/42/EPX2UU43/dist'), 'sites/42/EPX2UU43/');
  assert.equal(websitePrefixFromTarget('sites/42/EPX2UU43/build/'), 'sites/42/EPX2UU43/');
  assert.equal(websitePrefixFromTarget('other/42/EPX2UU43/dist'), '');
  assert.equal(websitePrefixFromTarget('sites/42'), '');
});

test('disabling a site requires a written reason', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [{ roles: JSON.stringify(['admin']), pro_expires_at: null }];
    if (sql.includes('SELECT * FROM websites')) {
      return [{ id: 9, website_id: 'STX0K1MD', subdomain: null, visibility: 'public', user_id: 'owner-1', name: 'Demo', url: 'https://stx0k1md.demox.site/' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const token = sign({ userId: 'admin-1', email: 'admin@demox.example' });
  const response = await main({
    path: '/website/update-visibility',
    httpMethod: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: { action: 'update_visibility', websiteId: 'STX0K1MD', visibility: 'disabled' }
  });
  const body = JSON.parse(response.body);
  assert.equal(body.success, false);
  assert.match(String(body.message || ''), /理由/);
});

test('admin cannot disable the official www site', async () => {
  queryImpl = async (sql) => {
    if (sql.includes('FROM user_roles')) return [{ roles: JSON.stringify(['admin']), pro_expires_at: null }];
    if (sql.includes('SELECT * FROM websites')) {
      return [{ id: 1, website_id: 'EPX2UU43', subdomain: 'www', visibility: 'public', user_id: 'owner' }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const token = sign({ userId: 'admin-1', email: 'admin@demox.example' });
  const response = await main({
    path: '/website/update-visibility',
    httpMethod: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: { action: 'update_visibility', websiteId: 'EPX2UU43', visibility: 'disabled' }
  });
  const body = JSON.parse(response.body);
  assert.equal(body.success, false);
  assert.match(String(body.message || ''), /主站/);
});

test('public site report requires a known website and reason', async () => {
  const calls = [];
  queryImpl = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('CREATE TABLE IF NOT EXISTS site_reports')) return [];
    if (sql.includes('FROM websites') && sql.includes('website_id')) {
      return [{ id: 9, website_id: 'STX0K1MD', user_id: 'user-1' }];
    }
    if (sql.includes('COUNT(*)')) return [{ n: 0 }];
    if (sql.includes('SELECT id FROM site_reports')) return [];
    if (sql.includes('INSERT INTO site_reports')) return { insertId: 1 };
    return [];
  };
  const missing = await main({
    path: '/website/report-site',
    httpMethod: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.9' },
    body: { action: 'report_site', websiteId: 'STX0K1MD', reason: 'not-a-reason' }
  });
  assert.equal(JSON.parse(missing.body).success, false);

  const okRes = await main({
    path: '/website/report-site',
    httpMethod: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.9' },
    body: { action: 'report_site', websiteId: 'STX0K1MD', reason: 'spam', note: 'ads', pageUrl: 'https://stx0k1md.demox.site/', host: 'stx0k1md.demox.site' }
  });
  const body = JSON.parse(okRes.body);
  assert.equal(body.success, true);
  assert.ok(calls.some((c) => String(c.sql).includes('INSERT INTO site_reports')));
});

test('staleObjectKeys only removes leftovers under the same website prefix', () => {
  const prefix = 'sites/u1/SITE1/';
  const keep = [
    'sites/u1/SITE1/dist/index.html',
    'sites/u1/SITE1/dist/assets/a.js'
  ];
  const existing = [
    ...keep,
    'sites/u1/SITE1/dist/assets/old.js',
    'sites/u1/SITE1/oldzip/index.html',
    'sites/u1/SITE2/dist/index.html',
    'sites/u2/SITE1/dist/index.html'
  ];
  assert.deepEqual(staleObjectKeys(existing, keep, prefix).sort(), [
    'sites/u1/SITE1/dist/assets/old.js',
    'sites/u1/SITE1/oldzip/index.html'
  ]);
  assert.deepEqual(staleObjectKeys(existing, keep, ''), []);
  assert.deepEqual(staleObjectKeys(existing, keep, 'sites/'), []);
});

test('staleObjectKeys keeps content-hashed assets and still drops non-hashed leftovers', () => {
  const prefix = 'sites/u1/SITE1/';
  const keep = ['sites/u1/SITE1/dist/index.html'];
  const keepNames = [
    'dist/assets/index-DRfpVgvc.js',
    'dist/assets/index-2JOqasvv.css',
    'dist/assets/mammoth.browser-BbbDp1Io.mjs',
    'dist/assets/main.a1b2c3d4.js',
    'dist/assets/main.8f3a2b1c.chunk.js',
    'dist/assets/index-ab-cd1234.js',
    'dist/assets/logo-DiwrgTda.svg',
    'dist/assets/font-Q1w2E3r4.woff2',
    'dist/assets/codec-a1b2c3d4.wasm',
    'dist/a1b2c3d4.js'
  ];
  const dropNames = [
    'dist/assets/old.js',
    'dist/assets/page-dashboard.js',
    'dist/assets/chunk-polyfills.js',
    'dist/assets/chunk-vendors.js',
    'dist/legacy.js',
    'dist/feedback.js',
    'dist/about.html',
    'oldzip/index.html',
    'dist/favicon.ico',
    'dist/logo.png',
    'dist/assets/index-DRfpVgvc.js.map'
  ];
  const existing = [
    ...keep,
    ...keepNames.map((name) => prefix + name),
    ...dropNames.map((name) => prefix + name),
    'sites/u2/SITE1/dist/assets/index-DRfpVgvc.js',
    'sites/u1/SITE1-evil/dist/assets/index-DRfpVgvc.js'
  ];
  assert.deepEqual(
    staleObjectKeys(existing, keep, prefix).sort(),
    dropNames.map((name) => prefix + name).sort()
  );
});

// ---- deploy lock / overlapping deploys ----
function createLockDb() {
  const rows = new Map();
  let now = 1_000_000;
  const impl = async (sql, params = []) => {
    if (sql.includes('CREATE TABLE IF NOT EXISTS website_deploy_locks')) return {};
    if (sql.includes('INSERT IGNORE INTO website_deploy_locks')) {
      if (!rows.has(params[0])) rows.set(params[0], { token: '', expires: 0 });
      return { affectedRows: 1 };
    }
    if (sql.includes('UPDATE website_deploy_locks') && sql.includes('expires_at < UTC_TIMESTAMP()')) {
      const [token, , ttl, id] = params;
      const row = rows.get(id);
      if (!row || row.expires >= now) return { affectedRows: 0 };
      row.token = token; row.expires = now + ttl * 1000;
      return { affectedRows: 1 };
    }
    if (sql.includes('UPDATE website_deploy_locks') && sql.includes('lock_token = ?')) {
      const [id, token] = params;
      const row = rows.get(id);
      if (!row || row.token !== token) return { affectedRows: 0 };
      row.token = ''; row.expires = 0;
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  return { impl, advance: (ms) => { now += ms; } };
}

function memoryProvider() {
  const store = new Map();
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    store,
    release: () => release(),
    gate,
    provider: {
      put: async (key, data) => { await gate; store.set(key, data); },
      list: async (prefix) => [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
      delete: async (key) => { store.delete(key); }
    }
  };
}

function zipEntries(names) {
  return names.map((entryName) => ({ entryName, isDirectory: false, getData: () => Buffer.from(entryName) }));
}

function zipBuffer(files) {
  const zip = new AdmZip();
  for (const [name, data] of files) {
    zip.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }
  return zip.toBuffer();
}

function parsedZipEntries(files) {
  return new AdmZip(zipBuffer(files)).getEntries();
}

async function lockedDeploy(mem, names, prefix) {
  const lock = await websiteApi.acquireWebsiteDeployLock('SITEA001', 'u1');
  try {
    return await websiteApi.deployZipToBucket({}, zipEntries(names), prefix, { ownerId: 'u1', websiteId: 'SITEA001', provider: mem.provider });
  } finally {
    await websiteApi.releaseWebsiteDeployLock(lock);
  }
}

test('two overlapping deploys to one site: second is rejected and no files from the first are lost', async () => {
  const db = createLockDb();
  queryImpl = db.impl;
  const mem = memoryProvider();
  const first = lockedDeploy(mem, ['index.html', 'assets/index-DRfpVgvc.js', 'legacy.js'], 'sites/u1/SITEA001/dist');
  await new Promise((r) => setImmediate(r));
  await assert.rejects(
    lockedDeploy(mem, ['index.html', 'assets/index-2JOqasvv.js'], 'sites/u1/SITEA001/dist'),
    (err) => err.code === 'DEPLOY_IN_PROGRESS'
  );
  mem.release();
  assert.equal(await first, 3);
  assert.deepEqual([...mem.store.keys()].sort(), [
    'sites/u1/SITEA001/dist/assets/index-DRfpVgvc.js',
    'sites/u1/SITEA001/dist/index.html',
    'sites/u1/SITEA001/dist/legacy.js'
  ]);

  // 锁已释放。串行重部署覆盖同名文件，保留上一版内容哈希 chunk，并清掉非哈希残留。
  assert.equal(await lockedDeploy(mem, ['index.html', 'assets/index-2JOqasvv.js'], 'sites/u1/SITEA001/dist'), 2);
  assert.deepEqual([...mem.store.keys()].sort(), [
    'sites/u1/SITEA001/dist/assets/index-2JOqasvv.js',
    'sites/u1/SITEA001/dist/assets/index-DRfpVgvc.js',
    'sites/u1/SITEA001/dist/index.html'
  ]);
});

test('redeploy overwrites same-path files, keeps old hashed assets, and leaves other prefixes alone', async () => {
  const mem = memoryProvider();
  mem.release();
  const prefix = 'sites/u1/SITEA001/dist';
  const opts = { ownerId: 'u1', websiteId: 'SITEA001', provider: mem.provider };
  mem.store.set('sites/u2/OTHER001/dist/index.html', Buffer.from('other-site'));
  await websiteApi.deployZipToBucket({}, [
    { entryName: 'index.html', isDirectory: false, getData: () => Buffer.from('old-html') },
    { entryName: 'assets/index-DRfpVgvc.js', isDirectory: false, getData: () => Buffer.from('old-chunk') },
    { entryName: 'assets/index-BbbDp1Io.css', isDirectory: false, getData: () => Buffer.from('old-css') },
    { entryName: 'legacy.js', isDirectory: false, getData: () => Buffer.from('legacy') },
    { entryName: 'about.html', isDirectory: false, getData: () => Buffer.from('about') }
  ], prefix, opts);

  const uploaded = await websiteApi.deployZipToBucket({}, [
    { entryName: 'index.html', isDirectory: false, getData: () => Buffer.from('new-html') },
    { entryName: 'assets/index-2JOqasvv.js', isDirectory: false, getData: () => Buffer.from('new-chunk') },
    { entryName: 'assets/logo.png', isDirectory: false, getData: () => Buffer.from('logo') }
  ], prefix, opts);

  assert.equal(uploaded, 3);
  assert.equal(mem.store.get('sites/u1/SITEA001/dist/index.html').toString(), 'new-html');
  assert.equal(mem.store.get('sites/u1/SITEA001/dist/assets/index-DRfpVgvc.js').toString(), 'old-chunk');
  assert.equal(mem.store.get('sites/u1/SITEA001/dist/assets/index-BbbDp1Io.css').toString(), 'old-css');
  assert.equal(mem.store.get('sites/u1/SITEA001/dist/assets/index-2JOqasvv.js').toString(), 'new-chunk');
  assert.equal(mem.store.get('sites/u2/OTHER001/dist/index.html').toString(), 'other-site');
  assert.equal(mem.store.has('sites/u1/SITEA001/dist/legacy.js'), false);
  assert.equal(mem.store.has('sites/u1/SITEA001/dist/about.html'), false);
});

test('deploy prune never deletes keys outside the website prefix', async () => {
  const deleted = [];
  const provider = {
    put: async () => {},
    list: async () => [
      { key: 'sites/u1/SITEA001/dist/legacy.js' },
      { key: 'sites/u1/SITEA001/dist/assets/index-DRfpVgvc.js' },
      { key: 'sites/u2/OTHER001/dist/index.html' },
      { key: 'sites/u1/SITEA001-evil/dist/index.html' }
    ],
    delete: async (key) => { deleted.push(key); }
  };
  const uploaded = await websiteApi.deployZipToBucket({}, zipEntries(['index.html']), 'sites/u1/SITEA001/dist', {
    ownerId: 'u1', websiteId: 'SITEA001', provider
  });
  assert.equal(uploaded, 1);
  assert.deepEqual(deleted, ['sites/u1/SITEA001/dist/legacy.js']);
});

test('deploy still succeeds when optional prune fails', async () => {
  let puts = 0;
  const listError = {
    put: async () => { puts += 1; },
    list: async () => { throw new Error('list unavailable'); },
    delete: async () => { throw new Error('should not delete'); }
  };
  const afterList = await websiteApi.deployZipToBucket({}, zipEntries(['index.html', 'assets/index-DRfpVgvc.js']), 'sites/u1/SITEA001/dist', {
    ownerId: 'u1', websiteId: 'SITEA001', provider: listError
  });
  assert.equal(afterList, 2);
  assert.equal(puts, 2);

  const deleteError = {
    put: async () => {},
    list: async () => [{ key: 'sites/u1/SITEA001/dist/legacy.js' }],
    delete: async () => { throw new Error('delete failed'); }
  };
  const afterDelete = await websiteApi.deployZipToBucket({}, zipEntries(['index.html']), 'sites/u1/SITEA001/dist', {
    ownerId: 'u1', websiteId: 'SITEA001', provider: deleteError
  });
  assert.equal(afterDelete, 1);
});

test('deploy of an executable member does not upload or delete existing site objects', async () => {
  const calls = [];
  const store = new Map([['sites/u1/SITEA001/dist/legacy.exe', Buffer.from('stock')]]);
  const provider = {
    put: async (key) => { calls.push(['put', key]); store.set(key, Buffer.from('new')); },
    list: async () => { calls.push(['list']); return [...store.keys()].map((key) => ({ key })); },
    delete: async (key) => { calls.push(['delete', key]); store.delete(key); }
  };
  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, [
      ...zipEntries(['index.html', 'bin/Setup.EXE']),
      { entryName: 'tools.exe/', isDirectory: true, getData: () => Buffer.from('') }
    ], 'sites/u1/SITEA001/dist', { ownerId: 'u1', websiteId: 'SITEA001', provider }),
    (err) => {
      assert.equal(err.code, 'EXECUTABLE_FILE_REJECTED');
      assert.match(err.message, /压缩包内的 bin\/Setup\.EXE/);
      assert.match(err.message, /GitHub Releases/);
      return true;
    }
  );
  assert.deepEqual(calls, []);
  assert.equal(store.get('sites/u1/SITEA001/dist/legacy.exe').toString(), 'stock');
});

test('a directory whose name ends in .exe is not an executable file', async () => {
  let puts = 0;
  const provider = {
    put: async () => { puts += 1; },
    list: async () => [],
    delete: async () => { throw new Error('should not delete'); }
  };
  const uploaded = await websiteApi.deployZipToBucket({}, [
    { entryName: 'tools.exe/', isDirectory: true, getData: () => Buffer.from('') },
    ...zipEntries(['index.html'])
  ], 'sites/u1/SITEA001/dist', { ownerId: 'u1', websiteId: 'SITEA001', provider });
  assert.equal(uploaded, 1);
  assert.equal(puts, 1);
});

test('nested executable archives are rejected before put or delete of existing site objects', async () => {
  const calls = [];
  const store = new Map([
    ['sites/u1/SITEA001/dist/legacy.js', Buffer.from('stock')],
    ['sites/u2/OTHER001/dist/index.html', Buffer.from('other')]
  ]);
  const provider = {
    put: async (key) => { calls.push(['put', key]); },
    list: async () => { calls.push(['list']); return [...store.keys()].map((key) => ({ key })); },
    delete: async (key) => { calls.push(['delete', key]); store.delete(key); }
  };
  const opts = { ownerId: 'u1', websiteId: 'SITEA001', provider };
  const prefix = 'sites/u1/SITEA001/dist';

  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, parsedZipEntries([
      ['index.html', '<!doctype html>'],
      ['vendor/libs.ZIP', zipBuffer([['bin/Setup.EXE', 'MZ']])]
    ]), prefix, opts),
    (err) => {
      assert.equal(err.code, 'EXECUTABLE_FILE_REJECTED');
      assert.match(err.message, /压缩包内的 vendor\/libs\.ZIP\/bin\/Setup\.EXE/);
      assert.match(err.message, /GitHub Releases/);
      assert.equal(String(err.message).includes('/agent'), false);
      assert.equal(String(err.fileName).includes('/tmp'), false);
      return true;
    }
  );

  let deep = zipBuffer([['payload/app.APK', 'apk']]);
  deep = zipBuffer([['inner.zip', deep]]);
  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, parsedZipEntries([
      ['index.html', '<!doctype html>'],
      ['outer.ZIP', deep]
    ]), prefix, opts),
    (err) => {
      assert.equal(err.code, 'EXECUTABLE_FILE_REJECTED');
      assert.equal(err.fileName, 'outer.ZIP/inner.zip/payload/app.APK');
      return true;
    }
  );

  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, parsedZipEntries([
      ['index.html', '<!doctype html>'],
      ['vendor/bad.zip', 'not-a-zip']
    ]), prefix, opts),
    (err) => {
      assert.equal(err.code, 'NESTED_ZIP_REJECTED');
      assert.equal(err.reason, 'corrupt');
      assert.match(err.message, /vendor\/bad\.zip/);
      return true;
    }
  );

  let nested = zipBuffer([['bin/app.exe', 'MZ']]);
  nested = zipBuffer([['d.zip', nested]]);
  nested = zipBuffer([['c.zip', nested]]);
  nested = zipBuffer([['b.zip', nested]]);
  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, parsedZipEntries([['a.zip', nested], ['index.html', '<!doctype html>']]), prefix, opts),
    (err) => {
      assert.equal(err.code, 'NESTED_ZIP_REJECTED');
      assert.equal(err.reason, 'depth');
      return true;
    }
  );

  let reads = 0;
  await assert.rejects(
    () => websiteApi.deployZipToBucket({}, [
      ...zipEntries(['index.html']),
      {
        entryName: 'vendor/huge.zip',
        isDirectory: false,
        header: { size: 0x7fffffff, method: 8, encrypted: false },
        getCompressedData() { reads += 1; return Buffer.from([1]); },
        getData() { throw new Error('should not allocate'); }
      }
    ], prefix, opts),
    (err) => {
      assert.equal(err.code, 'NESTED_ZIP_REJECTED');
      assert.equal(err.reason, 'bytes');
      return true;
    }
  );

  assert.equal(reads, 0);
  assert.deepEqual(calls, []);
  assert.equal(store.get('sites/u1/SITEA001/dist/legacy.js').toString(), 'stock');
  assert.equal(store.get('sites/u2/OTHER001/dist/index.html').toString(), 'other');
});

test('a nested zip of html, js, json, and an image still deploys', async () => {
  const puts = [];
  const store = new Map([['sites/u2/OTHER001/dist/index.html', Buffer.from('other')]]);
  const provider = {
    put: async (key) => { puts.push(key); store.set(key, Buffer.from('new')); },
    list: async () => [...store.keys()].map((key) => ({ key })),
    delete: async (key) => { store.delete(key); }
  };
  const uploaded = await websiteApi.deployZipToBucket({}, parsedZipEntries([
    ['index.html', '<!doctype html><title>ok</title>'],
    ['assets/pkg.zip', zipBuffer([
      ['index.html', '<!doctype html>'],
      ['app.js', 'console.log(1)'],
      ['data.json', '{"ok":true}'],
      ['logo.png', 'png']
    ])]
  ]), 'sites/u1/SITEA001/dist', { ownerId: 'u1', websiteId: 'SITEA001', provider });
  assert.equal(uploaded, 2);
  assert.deepEqual(puts.sort(), [
    'sites/u1/SITEA001/dist/assets/pkg.zip',
    'sites/u1/SITEA001/dist/index.html'
  ]);
  assert.equal(store.get('sites/u2/OTHER001/dist/index.html').toString(), 'other');
});

test('init and upload reject executable names and zip members before publishing', async () => {
  const previousQuery = queryImpl;
  let queries = 0;
  queryImpl = async (sql) => {
    queries += 1;
    if (String(sql).includes('product_events')) return { affectedRows: 1 };
    throw new Error(`unexpected query: ${sql}`);
  };

  try {
    const named = await request('init_deploy_upload', {
      fileName: 'Setup.EXE',
      totalSize: 12,
      sha256: 'ab'.repeat(32)
    });
    const namedBody = JSON.parse(named.body);
    assert.equal(named.statusCode, 200);
    assert.equal(namedBody.success, false);
    assert.equal(namedBody.code, 'EXECUTABLE_FILE_REJECTED');
    assert.match(namedBody.message, /Setup\.EXE/);
    assert.match(namedBody.message, /可执行文件（\.exe）/);
    assert.match(namedBody.message, /GitHub Releases/);
    assert.equal(queries, 0);

    const zip = new AdmZip();
    zip.addFile('index.html', Buffer.from('<!doctype html><title>ok</title>'));
    zip.addFile('payload/setup.msi', Buffer.from('not-a-real-installer'));
    const packed = await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: zip.toBuffer().toString('base64')
    });
    const packedBody = JSON.parse(packed.body);
    assert.equal(packedBody.success, false);
    assert.equal(packedBody.code, 'EXECUTABLE_FILE_REJECTED');
    assert.match(packedBody.message, /压缩包内的 payload\/setup\.msi/);
    assert.match(packedBody.message, /GitHub Releases/);

    const plain = new AdmZip();
    plain.addFile('index.html', Buffer.from('<!doctype html><title>ok</title>'));
    plain.addFile('app.js', Buffer.from('console.log(1)'));
    const allowed = await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: plain.toBuffer().toString('base64')
    });
    const allowedBody = JSON.parse(allowed.body);
    assert.notEqual(allowedBody.code, 'EXECUTABLE_FILE_REJECTED');
    assert.equal(String(allowedBody.message || '').includes('可执行文件'), false);
  } finally {
    queryImpl = previousQuery;
  }
});

test('upload_and_deploy rejects nested zip executables before site writes, and still allows a normal nested zip', async () => {
  const previousQuery = queryImpl;
  const sqls = [];
  queryImpl = async (sql) => {
    sqls.push(String(sql));
    if (String(sql).includes('product_events')) return { affectedRows: 1 };
    throw new Error(`unexpected query: ${sql}`);
  };

  try {
    const exeZip = zipBuffer([
      ['index.html', '<!doctype html><title>ok</title>'],
      ['vendor/libs.ZIP', zipBuffer([['bin/Setup.EXE', 'MZ']])]
    ]);
    const rejected = await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: exeZip.toString('base64')
    });
    const rejectedBody = JSON.parse(rejected.body);
    assert.equal(rejected.statusCode, 200);
    assert.equal(rejectedBody.success, false);
    assert.equal(rejectedBody.code, 'EXECUTABLE_FILE_REJECTED');
    assert.match(rejectedBody.message, /vendor\/libs\.ZIP\/bin\/Setup\.EXE/);
    assert.equal(String(rejectedBody.fileName).includes('/agent'), false);

    let deep = zipBuffer([['app.apk', 'apk']]);
    deep = zipBuffer([['mid.ZIP', deep]]);
    const deepZip = zipBuffer([
      ['index.html', '<!doctype html>'],
      ['outer.zip', deep]
    ]);
    const deepRejected = JSON.parse((await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: deepZip.toString('base64')
    })).body);
    assert.equal(deepRejected.code, 'EXECUTABLE_FILE_REJECTED');
    assert.equal(deepRejected.fileName, 'outer.zip/mid.ZIP/app.apk');

    const broken = JSON.parse((await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: zipBuffer([
        ['index.html', '<!doctype html>'],
        ['vendor/bad.zip', 'not-a-zip']
      ]).toString('base64')
    })).body);
    assert.equal(broken.code, 'NESTED_ZIP_REJECTED');
    assert.equal(broken.reason, 'corrupt');
    assert.equal(sqls.some((sql) => /websites|website_deploy_locks|storage_buckets/i.test(sql)), false);

    const safe = JSON.parse((await request('upload_and_deploy', {
      fileName: 'dist.zip',
      fileContentBase64: zipBuffer([
        ['index.html', '<!doctype html><title>ok</title>'],
        ['assets/pkg.zip', zipBuffer([
          ['app.js', 'console.log(1)'],
          ['data.json', '{"ok":true}'],
          ['logo.png', 'png']
        ])]
      ]).toString('base64')
    })).body);
    assert.notEqual(safe.code, 'EXECUTABLE_FILE_REJECTED');
    assert.notEqual(safe.code, 'NESTED_ZIP_REJECTED');
    assert.equal(String(safe.message || '').includes('可执行文件'), false);

    assert.equal(websiteApi.isTerminalDeployFailure('EXECUTABLE_FILE_REJECTED'), true);
    assert.equal(websiteApi.isTerminalDeployFailure('NESTED_ZIP_REJECTED'), true);
    assert.equal(websiteApi.isTerminalDeployFailure('UPLOAD_INCOMPLETE'), false);
  } finally {
    queryImpl = previousQuery;
  }
});

test('an expired deploy lock (crashed instance) can be taken over after TTL', async () => {
  const db = createLockDb();
  queryImpl = db.impl;
  await websiteApi.acquireWebsiteDeployLock('SITEB001', 'u1'); // never released
  await assert.rejects(websiteApi.acquireWebsiteDeployLock('SITEB001', 'u1'), { code: 'DEPLOY_IN_PROGRESS' });
  db.advance(179 * 1000);
  await assert.rejects(websiteApi.acquireWebsiteDeployLock('SITEB001', 'u1'), { code: 'DEPLOY_IN_PROGRESS' });
  db.advance(2 * 1000);
  const lock = await websiteApi.acquireWebsiteDeployLock('SITEB001', 'u1');
  assert.ok(lock.token);
});

test('deploy lock TTL defaults to 3 minutes', () => {
  assert.equal(websiteApi.DEPLOY_LOCK_TTL_SECONDS, 180);
});

// ---- CDN purge retry / warning ----
test('cache purge retries with backoff and succeeds after a transient 432 quota error', async () => {
  const sleeps = [];
  let calls = 0;
  websiteApi.setPurgeRuntime({
    retryDelaysMs: [10, 20, 40],
    sleep: async (ms) => { sleeps.push(ms); },
    runTask: async (task) => {
      calls++;
      if (task.type === 'purge_prefix' && calls < 3) throw new Error('HTTP 432 LimitExceeded');
      return { type: task.type, targets: task.targets, failedList: [] };
    }
  });
  try {
    const result = await websiteApi.purgeSiteCache({ websiteId: 'SITEC001', originHost: 'sites.demox.site', ownerId: 'u1' });
    assert.equal(result.success, true);
    assert.equal(result.tasks[0].attempts, 3);
    assert.deepEqual(sleeps, [10, 20]);
    assert.equal(websiteApi.cachePurgeWarning(result), null);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('persistent cache purge failure is surfaced as success=false plus a warning', async () => {
  websiteApi.setPurgeRuntime({
    retryDelaysMs: [1, 1],
    sleep: async () => {},
    runTask: async () => { throw new Error('HTTP 432 quota exceeded'); }
  });
  try {
    const result = await websiteApi.purgeSiteCache({ websiteId: 'SITEC002', originHost: 'sites.demox.site', ownerId: 'u1' });
    assert.equal(result.success, false);
    assert.ok(result.tasks.every((t) => t.success === false && t.attempts === 3));
    assert.match(websiteApi.cachePurgeWarning(result), /432 quota exceeded/);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('deploy purge targets the versioned (v2) and legacy edge resolve-cache keys', async () => {
  const seen = [];
  websiteApi.setPurgeRuntime({
    retryDelaysMs: [],
    sleep: async () => {},
    runTask: async (task) => { seen.push(task); return { type: task.type, targets: task.targets, failedList: [] }; }
  });
  try {
    const result = await websiteApi.purgeSiteCache({
      websiteId: 'LCJAIAC0',
      subdomain: 'letters-from-the-hill',
      subdomainDomain: 'demox.site',
      originHost: 'site-3.demox.site',
      ownerId: 'u1'
    });
    assert.equal(result.success, true);
    const urlTask = seen.find((t) => t.type === 'purge_url');
    assert.deepEqual(urlTask.targets.sort(), [
      'https://resolve.demox.site/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/host/demox.site/letters-from-the-hill',
      'https://resolve.demox.site/v2/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/v2/host/demox.site/letters-from-the-hill'
    ]);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('purge FailedList entries count as failure and are retried', async () => {
  let calls = 0;
  websiteApi.setPurgeRuntime({
    retryDelaysMs: [1],
    sleep: async () => {},
    runTask: async (task) => { calls++; return { type: task.type, targets: task.targets, failedList: [{ Target: 'https://x/' }] }; }
  });
  try {
    const result = await websiteApi.purgeSiteCache({ websiteId: 'SITEC003' });
    assert.equal(result.success, false);
    assert.match(websiteApi.cachePurgeWarning(result), /https:\/\/x\//);
    assert.equal(calls, 4);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

// ---- disk-based geo lookup (geoip-lite data files read with fs.readSync, library never loaded) ----
const geoipLiteLoaded = () => Object.keys(require.cache).some((k) => k.includes(`${require('path').sep}geoip-lite${require('path').sep}`));
const openGeoDataFds = () => {
  try {
    return require('fs').readdirSync('/proc/self/fd').filter((fd) => {
      try { return /geoip-lite[\\/]data[\\/].*\.dat$/.test(require('fs').readlinkSync(`/proc/self/fd/${fd}`)); } catch (e) { return false; }
    }).length;
  } catch (e) {
    return null; // no /proc (non-Linux): skip the fd assertions
  }
};

test('geoip-lite is not loaded when the module is required', () => {
  assert.equal(geoipLoadedAtRequire, false);
});

test('geo lookup skips private/empty IPs without opening data files, then reads from disk for a public IP', () => {
  assert.deepEqual(websiteApi.lookupGeoByIp(''), { country: 'UNKNOWN', province: 'UNKNOWN' });
  assert.deepEqual(websiteApi.lookupGeoByIp('10.1.2.3'), { country: 'UNKNOWN', province: 'UNKNOWN' });
  assert.deepEqual(websiteApi.lookupGeoByIp('192.168.0.9, 8.8.8.8'), { country: 'UNKNOWN', province: 'UNKNOWN' });
  const before = openGeoDataFds();
  if (before !== null) assert.equal(before, 0);
  const hit = websiteApi.lookupGeoByIp('8.8.8.8');
  assert.equal(hit.country, 'US');
  assert.deepEqual(websiteApi.lookupGeoByIp('8.8.8.8'), hit);
  const after = openGeoDataFds();
  if (after !== null) assert.ok(after >= 2 && after <= 3, `expected 2-3 open data files, got ${after}`);
  assert.equal(geoipLiteLoaded(), false, 'geoip-lite library must not be loaded into memory');
});

test('disk geo lookup returns the same country/region/city as geoip-lite', () => {
  const disk = websiteApi._getGeoipForTest();
  assert.ok(disk, 'geoip-lite data files should be found next to the package');
  const lite = require('geoip-lite');
  const ips = ['8.8.8.8', '1.1.1.1', '114.114.114.114', '223.5.5.5', '180.101.49.11', '1.0.0.0', '223.255.255.255',
    '2001:4860:4860::8888', '2400:3200::1', '240e:e9:8800::1', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '0:0:0:0:0:FFFF:1.1.1.1',
    '10.0.0.1', '0.0.0.1', 'not-an-ip'];
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let i = 0; i < 300; i++) ips.push([1 + Math.floor(rnd() * 223), 0, 0, 0].map((v, j) => (j ? Math.floor(rnd() * 256) : v)).join('.'));
  const pick = (r) => (r ? [r.country || '', r.region || '', r.city || ''] : null);
  for (const ip of ips) assert.deepEqual(pick(disk.lookup(ip)), pick(lite.lookup(ip)), ip);
});

// ---- 封禁 / 删除 / 改前缀：边缘解析缓存（v2 + 旧格式）必须被清理 ----

function capturePurges() {
  const tasks = [];
  websiteApi.setPurgeRuntime({
    retryDelaysMs: [],
    sleep: async () => {},
    runTask: async (task) => { tasks.push(task); return { type: task.type, targets: task.targets, failedList: [] }; }
  });
  return {
    tasks,
    resolveTargets: () => tasks.filter((t) => t.type === 'purge_url').flatMap((t) => t.targets).sort()
  };
}

function lenientSchemaQueries(sql) {
  if (sql.includes('information_schema.COLUMNS')) return [];
  if (sql.startsWith('ALTER TABLE') || sql.includes('CREATE TABLE IF NOT EXISTS')) return { affectedRows: 0 };
  return null;
}

test('resolve_subdomain happy path issues a single websites SELECT (no schema-fallback fan-out)', async () => {
  const websiteSelects = [];
  queryImpl = async (sql) => {
    const schema = lenientSchemaQueries(sql);
    if (schema) return schema;
    if (sql.includes('FROM websites w')) {
      websiteSelects.push(sql);
      return [{
        path: 'sites/u/ONEHIT/dist',
        user_id: 'u',
        project_id: null,
        website_id: 'ONEHIT01',
        visibility: 'public',
        hide_watermark: 0,
        origin_host: 'sites.demox.site',
        seo_title: null,
        seo_description: null,
        og_image: null
      }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const response = await request('resolve_subdomain', { subdomain: 'onehit', domain: 'demox.site' });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.success, true);
  assert.equal(body.websiteId, 'ONEHIT01');
  assert.equal(websiteSelects.length, 1, `expected 1 websites SELECT, got ${websiteSelects.length}`);
  assert.match(websiteSelects[0], /OR LOWER\(w\.website_id\) = \?/);
});

test('resolve_subdomain for a banned site is a real answer: success:true with visibility=disabled', async () => {
  queryImpl = async (sql) => {
    const schema = lenientSchemaQueries(sql);
    if (schema) return schema;
    if (sql.includes('FROM websites w')) {
      return [{
        path: 'sites/u/LCJAIAC0/dist', user_id: 'u', project_id: null, website_id: 'LCJAIAC0',
        visibility: 'disabled', hide_watermark: 0, origin_host: 'site-3.demox.site'
      }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  const response = await request('resolve_subdomain', { subdomain: 'letters-from-the-hill', domain: 'demox.site' });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.success, true);
  assert.equal(body.visibility, 'disabled');
  assert.equal(body.path, 'sites/u/LCJAIAC0/dist');
});

test('resolve_subdomain for a deleted site is a real "not found" (success:false, message "not found")', async () => {
  queryImpl = async (sql) => {
    const schema = lenientSchemaQueries(sql);
    if (schema) return schema;
    if (sql.includes('FROM websites w')) return [];
    throw new Error(`Unexpected query: ${sql}`);
  };
  const response = await request('resolve_subdomain', { subdomain: 'letters-from-the-hill', domain: 'demox.site' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { success: false, message: 'not found' });
});

test('unban (update_visibility) clears v2 + legacy resolve keys, including custom domains', async () => {
  const purges = capturePurges();
  try {
    queryImpl = async (sql) => {
      if (sql.includes('FROM user_roles')) return [{ roles: JSON.stringify(['admin']), pro_expires_at: null }];
      if (sql.includes('SELECT * FROM websites')) {
        return [{ id: 9, website_id: 'LCJAIAC0', subdomain: 'letters-from-the-hill', subdomain_domain: 'demox.site', visibility: 'disabled', user_id: 'u', path: 'sites/u/LCJAIAC0/dist' }];
      }
      if (sql.includes('CREATE TABLE IF NOT EXISTS')) return { affectedRows: 0 };
      if (sql.includes('FROM custom_domain_routes r')) return [{ hostname: 'example.com', label: 'blog' }];
      if (sql.includes('FROM storage_buckets')) return [];
      if (sql.startsWith('UPDATE websites SET visibility')) return { affectedRows: 1 };
      throw new Error(`Unexpected query: ${sql}`);
    };
    const token = sign({ userId: 'admin-1', email: 'admin@demox.example' });
    const response = await main({
      path: '/website/update-visibility',
      httpMethod: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { action: 'update_visibility', websiteId: 'LCJAIAC0', visibility: 'public' }
    });
    assert.equal(JSON.parse(response.body).success, true, response.body);
    assert.deepEqual(purges.resolveTargets(), [
      'https://resolve.demox.site/custom/blog.example.com',
      'https://resolve.demox.site/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/host/demox.site/letters-from-the-hill',
      'https://resolve.demox.site/v2/custom/blog.example.com',
      'https://resolve.demox.site/v2/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/v2/host/demox.site/letters-from-the-hill'
    ]);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('delete clears v2 + legacy resolve keys (default, prefix, custom domain) after removing the row', async () => {
  const purges = capturePurges();
  const order = [];
  try {
    queryImpl = async (sql) => {
      const access = ownerAccessQueries(sql);
      if (access) return access;
      if (sql.includes('SELECT * FROM websites WHERE')) {
        return [{ id: 9, website_id: 'LCJAIAC0', subdomain: 'letters-from-the-hill', subdomain_domain: 'demox.site', user_id: 'user-feishu', project_id: null, path: 'sites/u/LCJAIAC0/dist' }];
      }
      if (sql.includes('FROM storage_buckets')) return [];
      if (sql.includes('CREATE TABLE IF NOT EXISTS')) return { affectedRows: 0 };
      if (sql.includes('FROM custom_domain_routes r')) return [{ hostname: 'example.com', label: '' }];
      if (sql.startsWith('DELETE FROM custom_domain_routes')) { order.push('routes'); return { affectedRows: 1 }; }
      if (sql.startsWith('DELETE FROM websites')) { order.push('row'); return { affectedRows: 1 }; }
      return [];
    };
    const body = JSON.parse((await request('delete', { websiteId: 'LCJAIAC0' })).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.deepEqual(order, ['routes', 'row']);
    const targets = purges.resolveTargets();
    for (const expected of [
      'https://resolve.demox.site/v2/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/v2/host/demox.site/letters-from-the-hill',
      'https://resolve.demox.site/host/demox.site/letters-from-the-hill',
      'https://resolve.demox.site/v2/custom/example.com'
    ]) {
      assert.ok(targets.includes(expected), `missing ${expected} in ${targets.join(', ')}`);
    }
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('set_subdomain clears both the old and the new prefix resolve keys (v2 + legacy)', async () => {
  const purges = capturePurges();
  try {
    queryImpl = async (sql) => {
      const access = ownerAccessQueries(sql);
      if (access) return access;
      if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
        return [{ id: 9, website_id: 'LCJAIAC0', subdomain: 'example-essay', subdomain_domain: 'demox.site', user_id: 'user-feishu', project_id: null }];
      }
      if (sql.includes('SELECT id FROM websites WHERE LOWER(website_id)')) return [];
      if (sql.startsWith('UPDATE websites SET subdomain')) return { affectedRows: 1 };
      return [];
    };
    const body = JSON.parse((await request('set_subdomain', { docId: 9, subdomain: 'letters-from-the-hill' })).body);
    assert.equal(body.success, true, JSON.stringify(body));
    assert.deepEqual(purges.resolveTargets(), [
      'https://resolve.demox.site/host/demox.site/example-essay',
      'https://resolve.demox.site/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/host/demox.site/letters-from-the-hill',
      'https://resolve.demox.site/v2/host/demox.site/example-essay',
      'https://resolve.demox.site/v2/host/demox.site/lcjaiac0',
      'https://resolve.demox.site/v2/host/demox.site/letters-from-the-hill'
    ]);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('clear_subdomain clears the removed prefix resolve keys (v2 + legacy)', async () => {
  const purges = capturePurges();
  try {
    queryImpl = async (sql) => {
      const access = ownerAccessQueries(sql);
      if (access) return access;
      if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
        return [{ id: 9, website_id: 'LCJAIAC0', subdomain: 'example-essay', subdomain_domain: 'demox.site', user_id: 'user-feishu', project_id: null }];
      }
      if (sql.startsWith('UPDATE websites SET subdomain = NULL')) return { affectedRows: 1 };
      return [];
    };
    const body = JSON.parse((await request('clear_subdomain', { docId: 9 })).body);
    assert.equal(body.success, true, JSON.stringify(body));
    const targets = purges.resolveTargets();
    assert.ok(targets.includes('https://resolve.demox.site/v2/host/demox.site/example-essay'));
    assert.ok(targets.includes('https://resolve.demox.site/host/demox.site/example-essay'));
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('a failing cache purge never fails set_subdomain; it is surfaced as a warning', async () => {
  websiteApi.setPurgeRuntime({ retryDelaysMs: [], sleep: async () => {}, runTask: async () => { throw new Error('HTTP 432 quota'); } });
  try {
    queryImpl = async (sql) => {
      const access = ownerAccessQueries(sql);
      if (access) return access;
      if (sql.includes('SELECT * FROM websites WHERE id = ?')) {
        return [{ id: 9, website_id: 'LCJAIAC0', subdomain: null, subdomain_domain: 'demox.site', user_id: 'user-feishu', project_id: null }];
      }
      if (sql.includes('SELECT id FROM websites WHERE LOWER(website_id)')) return [];
      if (sql.startsWith('UPDATE websites SET subdomain')) return { affectedRows: 1 };
      return [];
    };
    const body = JSON.parse((await request('set_subdomain', { docId: 9, subdomain: 'letters-from-the-hill' })).body);
    assert.equal(body.success, true);
    assert.match(body.warning, /432 quota/);
  } finally {
    websiteApi.setPurgeRuntime();
  }
});

test('database errors that echo emails or tokens are redacted before they are logged (v13)', async () => {
  const leakyToken = sign({ userId: 'leaky-user', email: 'leaky.person@example.com' });
  const before = logGuard.lines.length;
  queryImpl = async () => {
    throw new Error(`Duplicate entry 'leaky.person@example.com' token=${leakyToken} refresh_token=${'Zx9'.repeat(22)}`);
  };
  for (const action of ['list', 'get_usage', 'list_projects', 'get_site_stats', 'list_tokens']) {
    await request(action, { websiteId: 'ABCDEFGH' }, 'leaky-user', 'leaky.person@example.com').catch(() => {});
  }
  const produced = logGuard.lines.slice(before);
  assert.ok(produced.length > 0, 'the failing queries should have produced log lines');
  assert.ok(produced.some((line) => line.text.includes('[email]') || line.text.includes('[jwt]')), 'redaction placeholders expected');
});

test('k2t- labels are reserved and never reach the database', async () => {
  let queried = false;
  queryImpl = async () => {
    queried = true;
    return [];
  };
  for (const label of ['k2t-www', 'k2t-sites', 'k2t-pub', 'k2t-ban', 'k2t-apex']) {
    const checked = JSON.parse((await request('check_subdomain', { subdomain: label })).body);
    assert.equal(checked.success, true, label);
    assert.equal(checked.available, false, label);
    assert.equal(checked.reason, 'invalid', label);
    const set = await request('set_subdomain', { docId: 9, subdomain: label });
    const body = JSON.parse(set.body);
    assert.equal(set.statusCode, 400, label);
    assert.equal(body.success, false, label);
    assert.equal(body.reason, 'invalid', label);
  }
  assert.equal(queried, false);
});

// ── 日志脱敏守卫（v13）：上面所有测试打出的日志里都不能出现 token、JWT、OAuth code 或邮箱 ──
test('no token, JWT, OAuth code or email reached any console log in this suite', () => {
  logGuard.assertNoLeaks();
});
