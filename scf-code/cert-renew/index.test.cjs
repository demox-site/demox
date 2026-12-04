'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { __private } = require('./index.js');

function config(overrides = {}) {
  return {
    domain: '*.demox.site',
    san: ['demox.site'],
    thresholdDays: 30,
    acmeDirectory: 'https://acme.test/directory',
    acmeEmail: 'test@demox.site',
    dnspodDomain: 'demox.site',
    zoneId: 'zone-test',
    region: 'ap-guangzhou',
    scfCustomDomain: 'api.demox.site',
    dnsPropagationMs: 0,
    dnsRetryPropagationMs: 0,
    reuseWithinDays: 7,
    reuseMinRemainingDays: 60,
    ...overrides
  };
}

function scfDomain({ certId = 'cert-old', endpoints = true, waf = false } = {}) {
  return {
    Domain: 'api.demox.site',
    Protocol: 'HTTPS',
    CertConfig: certId ? { CertificateId: certId } : {},
    EndpointsConfig: endpoints
      ? [{
          Namespace: 'demox',
          FunctionName: 'demox-function-api',
          Qualifier: '$LATEST',
          PathMatch: '/*'
        }]
      : [],
    ...(waf ? { WafConfig: { WafOpen: 'OPEN' } } : {})
  };
}

test('invalid timer Message cannot force a renewal', () => {
  assert.equal(__private.parseForce({ force: true }), true);
  assert.equal(__private.parseForce({ Message: '{"force":true}' }), true);
  assert.equal(__private.parseForce({ Message: 'not-json' }), false);
  assert.equal(__private.parseForce({ Message: '{"force":false}' }), false);
});

test('renewal exits without writes while the certificate is outside the threshold', async () => {
  const calls = [];
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const service = __private.createRenewService({
    config: config(),
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        return {
          AccelerationDomains: [{
            DomainName: '*.demox.site',
            Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: future }] }
          }]
        };
      },
      dnspod: async (action) => { calls.push(['dnspod', action]); },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') {
          return {
            CertificateId: 'cert-old',
            Domain: '*.demox.site',
            SubjectAltName: ['*.demox.site', 'demox.site'],
            CertEndTime: future,
            Status: 1
          };
        }
        return { Certificates: [] };
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        return scfDomain({ certId: 'cert-old' });
      }
    },
    logger: { log() {}, warn() {} }
  });

  const result = await service.renew();
  assert.equal(result.renewed, false);
  assert.equal(result.reason, 'not_due');
  assert.deepEqual(calls, [
    ['teo', 'DescribeAccelerationDomains'],
    ['scf', 'GetCustomDomain'],
    ['ssl', 'DescribeCertificate']
  ]);
});

test('forced renewal writes DNS challenge, uploads SSL, and binds EdgeOne in order', async () => {
  const calls = [];
  const logs = [];
  let challengeOptions;
  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const apis = {
    teo: async (action, payload) => {
      calls.push(['teo', action, payload]);
      if (action === 'DescribeAccelerationDomains') {
        return {
          AccelerationDomains: ['demox.site', 'www.demox.site', '*.demox.site'].map((DomainName) => ({
            DomainName,
            Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: soon }] }
          }))
        };
      }
      return {};
    },
    dnspod: async (action, payload) => {
      calls.push(['dnspod', action, payload]);
      return action === 'CreateRecord' ? { RecordId: 42 } : {};
    },
    ssl: async (action, payload) => {
      calls.push(['ssl', action, payload]);
      if (action === 'DescribeCertificate') {
        return {
          CertificateId: 'cert-old',
          Domain: '*.demox.site',
          SubjectAltName: ['*.demox.site', 'demox.site'],
          CertEndTime: soon,
          Status: 1
        };
      }
      if (action === 'DescribeCertificates') return { Certificates: [] };
      return { CertificateId: 'cert-new' };
    },
    scf: async (action, payload) => {
      calls.push(['scf', action, payload]);
      if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old', waf: true });
      return {};
    }
  };
  const fakeAcme = {
    crypto: {
      createPrivateKey: async () => 'account-key',
      createCsr: async () => [Buffer.from('private-key'), 'csr']
    },
    Client: class Client {
      async auto(options) {
        challengeOptions = options;
        const challenge = { type: 'dns-01' };
        await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
        await options.challengeRemoveFn({}, challenge);
        return 'certificate';
      }
    }
  };
  const issuedAt = Date.parse('2026-10-15T12:00:00Z');
  const service = __private.createRenewService({
    config: config(),
    clock: () => issuedAt,
    apis,
    acmeClient: fakeAcme,
    wait: async () => {},
    logger: { log: (line) => logs.push(String(line)), warn() {} }
  });

  const result = await service.renew({ force: true });
  assert.equal(result.renewed, true);
  assert.equal(result.path, 'issue');
  assert.equal(result.oldCertId, 'cert-old');
  assert.equal(result.newCertId, 'cert-new');
  assert.equal(result.attempt, 'dns-01');
  assert.equal(logs.some((line) => line.includes('decision path=issue')), true);
  assert.equal(logs.join('\n').includes('private-key'), false);
  assert.equal(challengeOptions.skipChallengeVerification, true);
  assert.deepEqual(calls.map((item) => item.slice(0, 2)), [
    ['teo', 'DescribeAccelerationDomains'],
    ['scf', 'GetCustomDomain'],
    ['ssl', 'DescribeCertificate'],
    ['ssl', 'DescribeCertificates'],
    ['dnspod', 'CreateRecord'],
    ['dnspod', 'DeleteRecord'],
    ['ssl', 'UploadCertificate'],
    ['teo', 'ModifyHostsCertificate'],
    ['scf', 'GetCustomDomain'],
    ['scf', 'UpdateCustomDomain']
  ]);
  const create = calls.find((item) => item[1] === 'CreateRecord');
  const modify = calls.find((item) => item[1] === 'ModifyHostsCertificate');
  const update = calls.find((item) => item[1] === 'UpdateCustomDomain');
  assert.equal(create[2].SubDomain, '_acme-challenge');
  assert.equal(modify[2].ZoneId, 'zone-test');
  assert.deepEqual(modify[2].Hosts, ['*.demox.site', 'demox.site']);
  const upload = calls.find((item) => item[1] === 'UploadCertificate');
  assert.equal(upload[2].Alias, 'wildcard-demox.site-LE-2026-10-15');
  assert.deepEqual(modify[2].ServerCertInfo, [{ CertId: 'cert-new' }]);
  assert.equal(update[2].Domain, 'api.demox.site');
  assert.equal(update[2].CertConfig.CertificateId, 'cert-new');
  assert.equal(update[2].WafConfig.WafOpen, 'OPEN');
  assert.equal(update[2].EndpointsConfig.length, 1);
  assert.equal(calls.some((item) => item[1] === 'UploadCertificate' && JSON.stringify(item[2]).includes('BEGIN PRIVATE KEY') && logs.join('\n').includes('BEGIN PRIVATE KEY')), false);
});

test('different cert ids outside the window do not bind or issue', async () => {
  const calls = [];
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const service = __private.createRenewService({
    config: config(),
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        return {
          AccelerationDomains: ['demox.site', 'www.demox.site', '*.demox.site'].map((DomainName) => ({
            DomainName,
            Certificate: { List: [{ Type: 'upload', CertId: 'cert-edge', ExpireTime: future }] }
          }))
        };
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-api' });
        throw new Error('should not update');
      },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') {
          return {
            CertificateId: 'cert-api',
            Domain: '*.demox.site',
            SubjectAltName: ['*.demox.site', 'demox.site'],
            CertEndTime: future,
            Status: 1
          };
        }
        throw new Error('should not list or upload');
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    logger: { log() {}, warn() {} }
  });

  const result = await service.renew();
  assert.equal(result.renewed, false);
  assert.equal(result.path, 'not-due');
  assert.equal(result.reason, 'not_due');
  assert.ok(result.targets.every((target) => target.due === false));
  assert.deepEqual(calls.map((item) => item.slice(0, 2)), [
    ['teo', 'DescribeAccelerationDomains'],
    ['scf', 'GetCustomDomain'],
    ['ssl', 'DescribeCertificate']
  ]);
});

test('SCF certificate bind refuses to update a domain with no routes', async () => {
  const service = __private.createRenewService({
    config: config(),
    apis: {
      scf: async () => scfDomain({ endpoints: false })
    },
    logger: { log() {}, warn() {} }
  });
  await assert.rejects(
    () => service.bindToScf('cert-new'),
    /没有路由/
  );
});

function acmeClientFor(auto) {
  return {
    crypto: {
      createPrivateKey: async () => 'account-key',
      createCsr: async () => [Buffer.from('private-key'), 'csr']
    },
    Client: class Client {
      async auto(options) {
        return auto(options);
      }
    }
  };
}

test('wildcard attempt order is dns-01 then a longer dns-01 retry', () => {
  assert.deepEqual(__private.WILDCARD_REJECTED_CHALLENGES, ['http-01', 'tls-alpn-01']);
  const override = process.env.DNS_RETRY_PROPAGATION_MS;
  const expectedDefault = override == null || override === '' ? 60_000 : Number.parseInt(override, 10);
  assert.equal(__private.CONFIG.dnsRetryPropagationMs, expectedDefault);
  assert.equal(__private.parseInteger(undefined, 60_000), 60_000);
  assert.equal(__private.parseInteger('45000', 60_000), 45_000);
  assert.deepEqual(__private.buildAttemptOrder({ dnsPropagationMs: 25_000, dnsRetryPropagationMs: 60_000 }), [
    { id: 'dns-01', propagationMs: 25_000 },
    { id: 'dns-01-retry', propagationMs: 60_000 }
  ]);
});

test('dns-01 validation failure retries once with the longer wait', async () => {
  const calls = [];
  const waits = [];
  let autos = 0;
  const service = __private.createRenewService({
    config: config({ dnsPropagationMs: 25, dnsRetryPropagationMs: 90 }),
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        if (action === 'DescribeAccelerationDomains') return { AccelerationDomains: [] };
        return {};
      },
      dnspod: async (action) => {
        calls.push(['dnspod', action]);
        return action === 'CreateRecord' ? { RecordId: 7 } : {};
      },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        return { CertificateId: 'cert-new' };
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        return {};
      }
    },
    acmeClient: acmeClientFor(async (options) => {
      autos += 1;
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      if (autos === 1) throw new Error('challenge invalid: dns');
      return 'certificate';
    }),
    wait: async (ms) => { waits.push(ms); },
    logger: { log() {}, warn() {} }
  });

  const result = await service.renew({ force: true });
  assert.equal(result.attempt, 'dns-01-retry');
  assert.equal(result.newCertId, 'cert-new');
  assert.deepEqual(waits, [25, 90]);
  assert.equal(calls.filter((item) => item[0] === 'dnspod' && item[1] === 'CreateRecord').length, 2);
});

test('DNSPod write failure is not retried and names the single attempt', async () => {
  const calls = [];
  const service = __private.createRenewService({
    config: config(),
    apis: {
      teo: async () => ({ AccelerationDomains: [] }),
      dnspod: async (action) => {
        calls.push(action);
        throw new Error('AuthFailure.SecretIdNotFound: rejected');
      },
      ssl: async (action) => {
        if (action === 'DescribeCertificate') {
          return { CertificateId: 'cert-old', CertEndTime: new Date(Date.now() + 5 * 86_400_000).toISOString(), Status: 1 };
        }
        if (action === 'DescribeCertificates') return { Certificates: [] };
        throw new Error('should not upload');
      },
      scf: async (action) => {
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        throw new Error('should not bind');
      }
    },
    acmeClient: acmeClientFor(async (options) => {
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, { type: 'dns-01' }, 'txt');
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });

  await assert.rejects(
    () => service.renew({ force: true }),
    (error) => {
      assert.equal(error.step, 'issue');
      assert.deepEqual(error.attempts.map((item) => item.id), ['dns-01']);
      assert.match(error.message, /DNSPod 写入 TXT 失败/);
      assert.match(error.message, /AuthFailure\.SecretIdNotFound/);
      assert.doesNotMatch(error.message, /dns-01-retry/);
      return true;
    }
  );
  assert.deepEqual(calls, ['CreateRecord']);
});

test('http-01 and tls-alpn-01 are rejected for the wildcard and do not write DNS', async () => {
  for (const type of ['http-01', 'tls-alpn-01']) {
    const calls = [];
    const service = __private.createRenewService({
      config: config(),
      apis: {
        teo: async () => ({ AccelerationDomains: [] }),
        dnspod: async (action) => { calls.push(action); return { RecordId: 1 }; },
        ssl: async () => ({}),
        scf: async () => scfDomain()
      },
      acmeClient: acmeClientFor(async (options) => {
        await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, { type }, 'token');
        return 'certificate';
      }),
      logger: { log() {}, warn() {} }
    });
    await assert.rejects(
      () => service.renew({ force: true }),
      (error) => error.step === 'issue' && error.message.includes(type) && error.message.includes('通配符')
    );
    assert.deepEqual(calls, []);
  }
});

test('renewal failure throws CERT_RENEW_FAILED instead of returning success:false', async () => {
  const errors = [];
  await assert.rejects(
    () => __private.runRenewal({}, {
      config: config(),
      apis: {
        teo: async () => { throw new Error('teo down'); },
        dnspod: async () => {},
        ssl: async () => {},
        scf: async () => ({})
      },
      logger: { log() {}, warn() {}, error: (line) => errors.push(line) }
    }),
    (error) => {
      assert.equal(error.code, 'CERT_RENEW_FAILED');
      assert.match(error.message, /^ALERT cert-renew failed step=read-expiry /);
      assert.match(error.message, /teo down/);
      return true;
    }
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^ALERT cert-renew failed step=read-expiry /);
});

test('a due renewal without SCF_CUSTOM_DOMAIN fails instead of skipping the api bind', async () => {
  const service = __private.createRenewService({
    config: config({ scfCustomDomain: '' }),
    apis: {
      teo: async (action) => (action === 'DescribeAccelerationDomains' ? { AccelerationDomains: [] } : {}),
      dnspod: async (action) => (action === 'CreateRecord' ? { RecordId: 1 } : {}),
      ssl: async () => ({ CertificateId: 'cert-new' }),
      scf: async () => { throw new Error('should not call scf'); }
    },
    acmeClient: acmeClientFor(async (options) => {
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });
  await assert.rejects(
    () => service.renew({ force: true }),
    (error) => error.step === 'bind-scf' && error.status === 'api not updated' && /api not updated/.test(error.message) && /SCF_CUSTOM_DOMAIN/.test(error.message)
  );
});

test('not-due check still skips renewal when SCF custom domain is unset', async () => {
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const service = __private.createRenewService({
    config: config({ scfCustomDomain: '' }),
    apis: {
      teo: async () => ({
        AccelerationDomains: [{
          DomainName: '*.demox.site',
          Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: future }] }
        }]
      }),
      scf: async () => { throw new Error('should not call scf'); },
      ssl: async () => { throw new Error('should not upload'); },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    logger: { log() {}, warn() {} }
  });
  const result = await service.renew();
  assert.equal(result.renewed, false);
  assert.equal(result.reason, 'not_due');
});

const NOV1 = Date.parse('2026-11-01T03:17:00+08:00');
const EDGE_EXPIRES = '2027-01-13T00:00:00+08:00';
const API_EXPIRES = '2026-11-23 00:00:00';

function accelerationDomains(certId, expireTime, hosts = ['demox.site', 'www.demox.site', '*.demox.site']) {
  return {
    AccelerationDomains: hosts.map((DomainName) => ({
      DomainName,
      Certificate: { List: [{ Type: 'upload', CertId: certId, ExpireTime: expireTime }] }
    }))
  };
}

function sslCert({ id, begin, end, names = ['*.demox.site', 'demox.site'], status = 1, privateKey = '' }) {
  return {
    CertificateId: id,
    Domain: names[0],
    SubjectAltName: names,
    CertBeginTime: begin,
    CertEndTime: end,
    Status: status,
    ...(privateKey ? { CertificatePrivateKey: privateKey } : {})
  };
}

test('2026-11-01 reuses the fresh EdgeOne cert for the due api domain and does not issue', async () => {
  const calls = [];
  const logs = [];
  const edgeCert = sslCert({
    id: 'cert-edge',
    begin: '2026-10-15 00:00:00',
    end: '2027-01-13 00:00:00'
  });
  const service = __private.createRenewService({
    config: config(),
    clock: () => NOV1,
    apis: {
      teo: async (action, payload) => {
        calls.push(['teo', action, payload]);
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-edge', EDGE_EXPIRES);
        throw new Error('should not modify edgeone');
      },
      scf: async (action, payload) => {
        calls.push(['scf', action, payload]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old', waf: true });
        return {};
      },
      ssl: async (action, payload) => {
        calls.push(['ssl', action, payload?.CertificateId || payload?.SearchKey || '']);
        if (action === 'DescribeCertificate' && payload.CertificateId === 'cert-old') {
          return sslCert({ id: 'cert-old', begin: '2026-08-25 00:00:00', end: API_EXPIRES, privateKey: '-----BEGIN PRIVATE KEY-----\nOLD\n-----END PRIVATE KEY-----' });
        }
        if (action === 'DescribeCertificate' && payload.CertificateId === 'cert-edge') return edgeCert;
        throw new Error(`unexpected ssl ${action}`);
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
    logger: { log: (line) => logs.push(String(line)), warn() {} }
  });

  const result = await service.renew();
  assert.equal(result.renewed, false);
  assert.equal(result.reused, true);
  assert.equal(result.path, 'reuse-bound');
  assert.equal(result.newCertId, 'cert-edge');
  assert.equal(result.targets.find((target) => target.role === 'sites').days, 72);
  assert.equal(result.targets.find((target) => target.role === 'www').days, 72);
  assert.equal(result.targets.find((target) => target.role === 'apex').days, 72);
  assert.equal(result.targets.find((target) => target.role === 'api').days, 21);
  assert.equal(result.targets.find((target) => target.role === 'api').due, true);
  assert.equal(result.targets.filter((target) => target.kind === 'edgeone').every((target) => target.due === false), true);
  assert.equal(result.edgeone.updated, false);
  assert.equal(result.scf.updated, true);
  assert.equal(result.scf.previousCertId, 'cert-old');
  assert.deepEqual(calls.map((item) => item.slice(0, 2)), [
    ['teo', 'DescribeAccelerationDomains'],
    ['scf', 'GetCustomDomain'],
    ['ssl', 'DescribeCertificate'],
    ['ssl', 'DescribeCertificate'],
    ['scf', 'GetCustomDomain'],
    ['scf', 'UpdateCustomDomain']
  ]);
  const update = calls.find((item) => item[1] === 'UpdateCustomDomain');
  assert.equal(update[2].CertConfig.CertificateId, 'cert-edge');
  assert.equal(update[2].WafConfig.WafOpen, 'OPEN');
  assert.equal(calls.some((item) => item[1] === 'ModifyHostsCertificate' || item[1] === 'UploadCertificate' || item[1] === 'DescribeCertificates'), false);
  assert.match(logs.join('\n'), /decision path=reuse-bound certificateId=cert-edge due=api:api\.demox\.site/);
  assert.equal(logs.join('\n').includes('BEGIN PRIVATE KEY'), false);
});

test('api bind failure is an explicit api not updated failure and does not issue', async () => {
  const calls = [];
  const logged = [];
  const service = __private.createRenewService({
    config: config(),
    clock: () => NOV1,
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-edge', EDGE_EXPIRES);
        return {};
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        throw new Error('UnauthorizedOperation: scf:GetFunction is required by UpdateCustomDomain');
      },
      ssl: async (action, payload) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate' && payload.CertificateId === 'cert-old') {
          return sslCert({ id: 'cert-old', begin: '2026-08-25 00:00:00', end: API_EXPIRES });
        }
        if (action === 'DescribeCertificate') return sslCert({ id: 'cert-edge', begin: '2026-10-15 00:00:00', end: '2027-01-13 00:00:00' });
        throw new Error('should not upload');
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
    logger: { log() {}, warn() {}, error: (line) => logged.push(String(line)) }
  });

  await assert.rejects(
    () => service.renew(),
    (error) => {
      assert.equal(error.step, 'bind-scf');
      assert.equal(error.status, 'api not updated');
      assert.match(error.message, /api not updated/);
      assert.match(error.message, /scf:GetFunction/);
      return true;
    }
  );
  assert.equal(calls.some((item) => item[1] === 'UploadCertificate' || item[1] === 'CreateRecord' || item[1] === 'ModifyHostsCertificate'), false);

  logged.length = 0;
  await assert.rejects(
    () => __private.runRenewal({}, {
      config: config(),
      clock: () => NOV1,
      apis: {
        teo: async (action) => (action === 'DescribeAccelerationDomains' ? accelerationDomains('cert-edge', EDGE_EXPIRES) : {}),
        scf: async (action) => {
          if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
          throw new Error('UnauthorizedOperation: scf:GetFunction is required by UpdateCustomDomain');
        },
        ssl: async (action, payload) => {
          if (action === 'DescribeCertificate' && payload.CertificateId === 'cert-old') {
            return sslCert({ id: 'cert-old', begin: '2026-08-25 00:00:00', end: API_EXPIRES });
          }
          if (action === 'DescribeCertificate') return sslCert({ id: 'cert-edge', begin: '2026-10-15 00:00:00', end: '2027-01-13 00:00:00' });
          throw new Error('should not upload');
        },
        dnspod: async () => { throw new Error('should not write dns'); }
      },
      acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
      logger: { log() {}, warn() {}, error: (line) => logged.push(String(line)) }
    }),
    (error) => {
      assert.equal(error.code, 'CERT_RENEW_FAILED');
      assert.equal(error.status, 'api not updated');
      assert.match(error.message, /status=api not updated/);
      assert.match(error.message, /step=bind-scf/);
      assert.doesNotMatch(error.message, /BEGIN PRIVATE KEY/);
      return true;
    }
  );
  assert.match(logged.join('\n'), /status=api not updated/);
});

test('fresh issue runs when no bound or recent certificate can cover the due targets', async () => {
  const calls = [];
  const logs = [];
  const now = Date.parse('2026-11-01T03:17:00+08:00');
  const soon = '2026-11-20T00:00:00+08:00';
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        calls.push(['teo', action, payload]);
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-old', soon);
        return {};
      },
      dnspod: async (action) => {
        calls.push(['dnspod', action]);
        return action === 'CreateRecord' ? { RecordId: 9 } : {};
      },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') {
          return sslCert({ id: 'cert-old', begin: '2026-08-22 00:00:00', end: '2026-11-20 00:00:00' });
        }
        if (action === 'DescribeCertificates') {
          return {
            Certificates: [
              sslCert({ id: 'cert-old-upload', begin: '2026-08-01 00:00:00', end: '2026-11-20 00:00:00' }),
              sslCert({ id: 'cert-short', begin: '2026-10-30 00:00:00', end: '2026-12-20 00:00:00' }),
              sslCert({ id: 'cert-other', begin: '2026-10-30 00:00:00', end: '2027-01-30 00:00:00', names: ['example.com'] })
            ]
          };
        }
        if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
        throw new Error(`unexpected ${action}`);
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        return {};
      }
    },
    acmeClient: acmeClientFor(async (options) => {
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log: (line) => logs.push(String(line)), warn() {} }
  });

  const result = await service.renew();
  assert.equal(result.path, 'issue');
  assert.equal(result.renewed, true);
  assert.equal(result.newCertId, 'cert-issued');
  assert.equal(result.attempt, 'dns-01');
  assert.match(logs.join('\n'), /decision path=issue/);
  const modify = calls.find((item) => item[1] === 'ModifyHostsCertificate');
  assert.deepEqual(modify[2].Hosts, ['*.demox.site', 'demox.site']);
  assert.equal(logs.join('\n').includes('private-key'), false);
  assert.equal(calls.filter((item) => item[0] === 'dnspod' && item[1] === 'CreateRecord').length, 1);
  assert.equal(calls.filter((item) => item[1] === 'UploadCertificate').length, 1);
  assert.equal(calls.some((item) => item[1] === 'ModifyHostsCertificate'), true);
  assert.equal(calls.some((item) => item[1] === 'UpdateCustomDomain'), true);
});

test('a recent SSL certificate for the same names is reused and already-bound targets are skipped', async () => {
  const calls = [];
  const logs = [];
  const now = Date.parse('2026-11-01T03:17:00+08:00');
  const begin = '2026-10-30 00:00:00';
  const end = '2027-01-28 00:00:00';
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-recent', '2026-11-18T00:00:00+08:00');
        throw new Error('should not modify edgeone');
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-recent' });
        throw new Error('should not update api');
      },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') {
          return sslCert({ id: 'cert-recent', begin, end: '2026-11-18 00:00:00' });
        }
        if (action === 'DescribeCertificates') {
          return { Certificates: [sslCert({ id: 'cert-recent', begin, end })] };
        }
        throw new Error('should not upload');
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
    logger: { log: (line) => logs.push(String(line)), warn() {} }
  });

  const result = await service.renew();
  assert.equal(result.path, 'reuse-ssl');
  assert.equal(result.renewed, false);
  assert.equal(result.newCertId, 'cert-recent');
  assert.equal(result.edgeone.reason, 'already_bound');
  assert.equal(result.scf.reason, 'already_bound');
  assert.match(logs.join('\n'), /decision path=reuse-ssl certificateId=cert-recent/);
  assert.match(logs.join('\n'), /decision path=bind-edgeone .*skip=already_bound/);
  assert.match(logs.join('\n'), /decision path=bind-scf certificateId=cert-recent reason=skip=already_bound/);
  assert.equal(calls.some((item) => ['UploadCertificate', 'ModifyHostsCertificate', 'UpdateCustomDomain', 'CreateRecord'].includes(item[1])), false);
});

test('certificate helpers cover the wildcard, reject a different name set, and drop private keys', () => {
  const specs = __private.edgeTargetsFor(__private.CONFIG);
  assert.deepEqual(specs.map((item) => item.host), [
    'demox.site',
    'www.demox.site',
    '*.demox.site'
  ]);
  assert.deepEqual(specs.map((item) => item.writable), [true, false, true]);
  assert.equal(__private.certCoversHost(['*.demox.site', 'demox.site'], 'api.demox.site'), true);
  assert.equal(__private.certCoversHost(['*.demox.site', 'demox.site'], 'www.demox.site'), true);
  assert.equal(__private.certCoversHost(['demox.site'], 'api.demox.site'), false);
  assert.equal(__private.sameDomainSet(['demox.site', '*.demox.site'], config()), true);
  assert.equal(__private.sameDomainSet(['*.demox.site'], config()), false);
  const now = Date.parse('2026-11-01T00:00:00+08:00');
  assert.equal(__private.parseCloudTime('2026-12-01 00:00:00'), Date.parse('2026-12-01T00:00:00+08:00'));
  assert.equal(__private.daysUntil('2026-12-01 00:00:00', now), 30);
  assert.equal(__private.daysUntil('2026-12-02 00:00:00', now), 31);
  assert.equal(__private.daysUntil('2026-12-01 00:00:00', Date.parse('2026-11-01T04:00:00+08:00')), 29);
  const selected = __private.selectReusableCertificate([
    { certificateId: 'too-old', domain: '*.demox.site', altNames: ['*.demox.site', 'demox.site'], beginTime: '2026-10-01 00:00:00', endTime: '2027-01-01 00:00:00', status: 1 },
    { certificateId: 'short', domain: '*.demox.site', altNames: ['*.demox.site', 'demox.site'], beginTime: '2026-10-30 00:00:00', endTime: '2026-12-15 00:00:00', status: 1 },
    { certificateId: 'empty-status', domain: '*.demox.site', altNames: ['demox.site', '*.demox.site'], beginTime: '2026-10-31 00:00:00', endTime: '2027-01-29 00:00:00', status: '' },
    { certificateId: 'null-status', domain: '*.demox.site', altNames: ['demox.site', '*.demox.site'], beginTime: '2026-10-31 00:00:00', endTime: '2027-01-29 00:00:00', status: null },
    { certificateId: 'zero-status', domain: '*.demox.site', altNames: ['demox.site', '*.demox.site'], beginTime: '2026-10-31 00:00:00', endTime: '2027-01-29 00:00:00', status: 0 },
    { certificateId: 'exactly-60', domain: '*.demox.site', altNames: ['demox.site', '*.demox.site'], beginTime: '2026-10-31 00:00:00', endTime: '2026-12-31 00:00:00', status: 1 },
    { certificateId: 'reuse-me', domain: '*.demox.site', altNames: ['demox.site', '*.demox.site'], beginTime: '2026-10-28 00:00:00', endTime: '2027-01-26 00:00:00', status: 1 }
  ], config(), now);
  assert.equal(selected.certificateId, 'reuse-me');
  assert.equal(__private.daysUntil('2026-12-31 00:00:00', now), 60);
  const view = __private.publicCertView({
    CertificateId: 'cert-x',
    Domain: '*.demox.site',
    SubjectAltName: ['*.demox.site', 'demox.site'],
    CertificatePrivateKey: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
    CertEndTime: API_EXPIRES
  });
  assert.equal(Object.hasOwn(view, 'CertificatePrivateKey'), false);
  assert.equal(JSON.stringify(view).includes('SECRET'), false);
  const alert = __private.formatRenewalAlert(Object.assign(new Error('boom -----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY----- Authorization: Bearer token-value'), { step: 'upload-ssl', status: 'api not updated', newCertId: 'cert-edge', path: 'reuse-bound' }));
  assert.match(alert, /status=api not updated/);
  assert.match(alert, /newCertId=cert-edge/);
  assert.match(alert, /path=reuse-bound/);
  assert.match(alert, /\[redacted-private-key\]/);
  assert.match(alert, /Authorization=\[redacted\]/);
  assert.equal(alert.includes('SECRET'), false);
  assert.equal(alert.includes('token-value'), false);
});

const SSL_DESCRIBE_DENIED = 'UnauthorizedOperation: ssl:DescribeCertificate is not authorized';
const SSL_LIST_DENIED = 'AuthFailure.UnauthorizedOperation: ssl:DescribeCertificates is not authorized';

function deniedReads(action) {
  if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
  if (action === 'DescribeCertificates') throw new Error(SSL_LIST_DENIED);
  return false;
}

test('2026-11-01 with DescribeCertificate denied still binds only api and does not issue', async () => {
  const calls = [];
  const warnings = [];
  let issued = 0;
  const service = __private.createRenewService({
    config: config(),
    clock: () => NOV1,
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-edge', EDGE_EXPIRES);
        throw new Error('should not modify edgeone');
      },
      scf: async (action, payload) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old', waf: true });
        return payload;
      },
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (deniedReads(action) === false) throw new Error(action === 'DescribeCertificate' ? SSL_DESCRIBE_DENIED : SSL_LIST_DENIED);
        throw new Error('should not upload');
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    acmeClient: acmeClientFor(async () => { issued += 1; throw new Error('should not issue'); }),
    logger: { log() {}, warn: (line) => warnings.push(String(line)) }
  });

  const result = await service.renew();
  assert.equal(result.path, 'reuse-bound');
  assert.equal(result.newCertId, 'cert-edge');
  assert.equal(result.renewed, false);
  assert.equal(result.scf.updated, true);
  assert.equal(result.targets.find((target) => target.role === 'api').days, null);
  assert.equal(result.targets.find((target) => target.role === 'api').due, true);
  assert.equal(result.targets.filter((target) => target.kind === 'edgeone').every((target) => target.due === false), true);
  assert.equal(issued, 0);
  assert.equal(calls.some((item) => ['UploadCertificate', 'CreateRecord', 'ModifyHostsCertificate', 'DescribeCertificates'].includes(item[1])), false);
  assert.match(warnings.join('\n'), /读取 api 证书到期失败/);
});

test('DescribeCertificates auth failure inside the window issues once; other list errors fail', async () => {
  const windowNow = Date.parse('2027-01-01T12:00:00Z');
  const soon = '2027-01-13T00:00:00+08:00';
  async function run(listError) {
    const calls = [];
    let issued = 0;
    const service = __private.createRenewService({
      config: config(),
      clock: () => windowNow,
      apis: {
        teo: async (action, payload) => {
          calls.push(['teo', action, payload]);
          if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-old', soon);
          return {};
        },
        dnspod: async (action) => {
          calls.push(['dnspod', action]);
          return action === 'CreateRecord' ? { RecordId: 7 } : {};
        },
        ssl: async (action, payload) => {
          calls.push(['ssl', action, payload]);
          if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
          if (action === 'DescribeCertificates') throw listError;
          if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
          throw new Error(`unexpected ${action}`);
        },
        scf: async (action, payload) => {
          calls.push(['scf', action]);
          if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
          return payload;
        }
      },
      acmeClient: acmeClientFor(async (options) => {
        issued += 1;
        const challenge = { type: 'dns-01' };
        await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
        await options.challengeRemoveFn({}, challenge);
        return 'certificate';
      }),
      wait: async () => {},
      logger: { log() {}, warn() {} }
    });
    return { service, calls, issued: () => issued };
  }

  const issued = await run(new Error(SSL_LIST_DENIED));
  const result = await issued.service.renew();
  assert.equal(result.path, 'issue');
  assert.equal(result.newCertId, 'cert-issued');
  assert.equal(issued.issued(), 1);
  assert.equal(issued.calls.filter((item) => item[1] === 'UploadCertificate').length, 1);
  assert.equal(issued.calls.filter((item) => item[1] === 'DescribeCertificates').length, 1);
  const upload = issued.calls.find((item) => item[1] === 'UploadCertificate');
  assert.equal(upload[2].Alias, 'wildcard-demox.site-LE-2027-01-01');
  assert.deepEqual(issued.calls.find((item) => item[1] === 'ModifyHostsCertificate')[2].Hosts, ['*.demox.site', 'demox.site']);

  const failed = await run(new Error('InternalError: ssl backend unavailable'));
  await assert.rejects(() => failed.service.renew(), (error) => {
    assert.equal(error.step, 'list-ssl');
    assert.match(error.message, /InternalError/);
    return true;
  });
  assert.equal(failed.issued(), 0);
  assert.equal(failed.calls.some((item) => item[1] === 'UploadCertificate' || item[1] === 'CreateRecord'), false);
});

test('force retry after a bind-scf failure reuses the bound cert and does not issue again', async () => {
  const now = Date.parse('2026-11-01T12:00:00Z');
  const calls = [];
  let issued = 0;
  let edge = { id: 'cert-old', expire: new Date(now + 10 * 86_400_000).toISOString() };
  let failScf = true;
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        calls.push(['teo', action, payload]);
        if (action === 'DescribeAccelerationDomains') {
          return accelerationDomains(edge.id, edge.expire);
        }
        if (action === 'ModifyHostsCertificate') {
          edge = { id: payload.ServerCertInfo[0].CertId, expire: new Date(now + 89 * 86_400_000).toISOString() };
          return {};
        }
        return {};
      },
      dnspod: async (action) => {
        calls.push(['dnspod', action]);
        return action === 'CreateRecord' ? { RecordId: 3 } : {};
      },
      ssl: async (action, payload) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        if (action === 'DescribeCertificates') throw new Error(SSL_LIST_DENIED);
        if (action === 'UploadCertificate') return { CertificateId: 'cert-new' };
        throw new Error(`unexpected ${action} ${JSON.stringify(payload)}`);
      },
      scf: async (action, payload) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        if (failScf) throw new Error('UnauthorizedOperation: scf:GetFunction is required by UpdateCustomDomain');
        return payload;
      }
    },
    acmeClient: acmeClientFor(async (options) => {
      issued += 1;
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });

  await assert.rejects(() => service.renew({ force: true }), (error) => {
    assert.equal(error.status, 'api not updated');
    assert.equal(error.newCertId, 'cert-new');
    assert.equal(error.path, 'issue');
    return true;
  });
  assert.equal(issued, 1);
  assert.deepEqual(calls.find((item) => item[1] === 'ModifyHostsCertificate')[2].Hosts, ['*.demox.site', 'demox.site']);
  failScf = false;
  const retry = await service.renew({ force: true });
  assert.equal(retry.path, 'reuse-bound');
  assert.equal(retry.newCertId, 'cert-new');
  assert.equal(retry.renewed, false);
  assert.equal(retry.scf.updated, true);
  assert.equal(issued, 1);
  assert.equal(calls.filter((item) => item[1] === 'UploadCertificate').length, 1);
  assert.equal(calls.filter((item) => item[1] === 'DescribeCertificates').length, 1);
});

test('force reuses a bound cert issued within 7 days without listing, and 82 days unknown still issues', async () => {
  const now = Date.parse('2026-11-01T12:00:00Z');
  const listed = [];
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action) => {
        if (action === 'DescribeAccelerationDomains') {
          return accelerationDomains('cert-recent', new Date(now + 70 * 86_400_000).toISOString());
        }
        throw new Error('should not modify edgeone');
      },
      scf: async (action, payload) => {
        if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
        return payload;
      },
      ssl: async (action, payload) => {
        if (action === 'DescribeCertificates') {
          listed.push(action);
          throw new Error(SSL_LIST_DENIED);
        }
        if (action === 'DescribeCertificate' && payload.CertificateId === 'cert-recent') {
          return sslCert({ id: 'cert-recent', begin: '2026-10-30 00:00:00', end: '2027-01-20 00:00:00' });
        }
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        throw new Error('should not upload');
      },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
    logger: { log() {}, warn() {} }
  });
  const reused = await service.renew({ force: true });
  assert.equal(reused.path, 'reuse-bound');
  assert.equal(reused.newCertId, 'cert-recent');
  assert.equal(listed.length, 0);

  let issued = 0;
  const short = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        if (action === 'DescribeAccelerationDomains') {
          return accelerationDomains('cert-old', new Date(now + 82 * 86_400_000).toISOString());
        }
        return payload;
      },
      dnspod: async (action) => (action === 'CreateRecord' ? { RecordId: 1 } : {}),
      ssl: async (action) => {
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        if (action === 'DescribeCertificates') throw new Error(SSL_LIST_DENIED);
        if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
        throw new Error(action);
      },
      scf: async (action, payload) => (action === 'GetCustomDomain' ? scfDomain({ certId: 'cert-old' }) : payload)
    },
    acmeClient: acmeClientFor(async (options) => {
      issued += 1;
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });
  const issuedResult = await short.renew({ force: true });
  assert.equal(issuedResult.path, 'issue');
  assert.equal(issued, 1);
});

test('www without an upload certificate is logged and never written', async () => {
  const calls = [];
  const logs = [];
  const now = Date.parse('2026-11-01T03:17:00+08:00');
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        calls.push(['teo', action, payload]);
        if (action === 'DescribeAccelerationDomains') {
          return {
            AccelerationDomains: [
              { DomainName: '*.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: '2026-11-20T00:00:00+08:00' }] } },
              { DomainName: 'demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: '2026-11-20T00:00:00+08:00' }] } },
              { DomainName: 'www.demox.site', Certificate: { List: [{ Type: 'managed', CertId: 'cert-managed', ExpireTime: '2026-11-10T00:00:00+08:00' }] } }
            ]
          };
        }
        return {};
      },
      dnspod: async (action) => (action === 'CreateRecord' ? { RecordId: 1 } : {}),
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        if (action === 'DescribeCertificates') throw new Error(SSL_LIST_DENIED);
        if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
        throw new Error(action);
      },
      scf: async (action, payload) => (action === 'GetCustomDomain' ? scfDomain({ certId: 'cert-old' }) : payload)
    },
    acmeClient: acmeClientFor(async (options) => {
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log: (line) => logs.push(String(line)), warn() {} }
  });
  const result = await service.renew();
  const www = result.targets.find((target) => target.role === 'www');
  assert.equal(www.writable, false);
  assert.equal(www.upload, false);
  assert.equal(www.due, false);
  assert.equal(www.certId, null);
  assert.match(logs.join('\n'), /www:www\.demox\.site present=true write=no upload=no/);
  assert.deepEqual(calls.find((item) => item[1] === 'ModifyHostsCertificate')[2].Hosts, ['*.demox.site', 'demox.site']);
});

test('unusable SSL certificates are not reused when DescribeCertificate is denied', async () => {
  const now = Date.parse('2026-11-01T00:00:00+08:00');
  let issued = 0;
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        if (action === 'DescribeAccelerationDomains') return accelerationDomains('cert-old', '2026-11-20T00:00:00+08:00');
        return payload;
      },
      dnspod: async (action) => (action === 'CreateRecord' ? { RecordId: 1 } : {}),
      ssl: async (action) => {
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        if (action === 'DescribeCertificates') {
          return {
            Certificates: [
              sslCert({ id: 'blank', begin: '2026-10-31 00:00:00', end: '2027-01-29 00:00:00', status: '' }),
              sslCert({ id: 'zero', begin: '2026-10-31 00:00:00', end: '2027-01-29 00:00:00', status: 0 }),
              sslCert({ id: 'missing', begin: '2026-10-31 00:00:00', end: '2027-01-29 00:00:00', status: null }),
              sslCert({ id: 'sixty', begin: '2026-10-31 00:00:00', end: '2026-12-31 00:00:00', status: 1 })
            ]
          };
        }
        if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
        throw new Error(action);
      },
      scf: async (action, payload) => (action === 'GetCustomDomain' ? scfDomain({ certId: 'cert-old' }) : payload)
    },
    acmeClient: acmeClientFor(async (options) => {
      issued += 1;
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });
  const result = await service.renew();
  assert.equal(result.path, 'issue');
  assert.equal(result.newCertId, 'cert-issued');
  assert.equal(issued, 1);
});

test('failed api bind alert names the reused certificate when describe is denied', async () => {
  const logged = [];
  await assert.rejects(
    () => __private.runRenewal({}, {
      config: config(),
      clock: () => NOV1,
      apis: {
        teo: async (action) => (action === 'DescribeAccelerationDomains' ? accelerationDomains('cert-edge', EDGE_EXPIRES) : {}),
        scf: async (action) => {
          if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
          throw new Error('UnauthorizedOperation: scf:GetFunction is required by UpdateCustomDomain');
        },
        ssl: async (action) => {
          if (action === 'DescribeCertificate' || action === 'DescribeCertificates') {
            throw new Error(action === 'DescribeCertificate' ? SSL_DESCRIBE_DENIED : SSL_LIST_DENIED);
          }
          throw new Error('should not upload');
        },
        dnspod: async () => { throw new Error('should not write dns'); }
      },
      acmeClient: acmeClientFor(async () => { throw new Error('should not issue'); }),
      logger: { log() {}, warn() {}, error: (line) => logged.push(String(line)) }
    }),
    (error) => {
      assert.equal(error.code, 'CERT_RENEW_FAILED');
      assert.equal(error.newCertId, 'cert-edge');
      assert.equal(error.path, 'reuse-bound');
      assert.match(error.message, /newCertId=cert-edge/);
      assert.match(error.message, /path=reuse-bound/);
      assert.match(error.message, /status=api not updated/);
      assert.doesNotMatch(error.message, /BEGIN PRIVATE KEY/);
      return true;
    }
  );
  assert.match(logged.join('\n'), /ALERT cert-renew failed step=bind-scf status=api not updated newCertId=cert-edge path=reuse-bound/);
});

test('timezone-less timestamps at 30 days are due and at 31 days are not', async () => {
  const now = Date.parse('2026-11-01T00:00:00+08:00');
  const calls = [];
  const service = __private.createRenewService({
    config: config(),
    clock: () => now,
    apis: {
      teo: async (action, payload) => {
        calls.push(['teo', action, payload]);
        if (action === 'DescribeAccelerationDomains') {
          return {
            AccelerationDomains: [
              { DomainName: '*.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-30', ExpireTime: '2026-12-01 00:00:00' }] } },
              { DomainName: 'demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-31', ExpireTime: '2026-12-02 00:00:00' }] } },
              { DomainName: 'www.demox.site', Certificate: { List: [{ Type: 'managed', CertId: 'cert-managed' }] } }
            ]
          };
        }
        return {};
      },
      dnspod: async (action) => (action === 'CreateRecord' ? { RecordId: 1 } : {}),
      ssl: async (action) => {
        calls.push(['ssl', action]);
        if (action === 'DescribeCertificate') throw new Error(SSL_DESCRIBE_DENIED);
        if (action === 'DescribeCertificates') throw new Error(SSL_LIST_DENIED);
        if (action === 'UploadCertificate') return { CertificateId: 'cert-issued' };
        throw new Error(action);
      },
      scf: async (action, payload) => (action === 'GetCustomDomain' ? scfDomain({ certId: 'cert-old' }) : payload)
    },
    acmeClient: acmeClientFor(async (options) => {
      const challenge = { type: 'dns-01' };
      await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
      await options.challengeRemoveFn({}, challenge);
      return 'certificate';
    }),
    wait: async () => {},
    logger: { log() {}, warn() {} }
  });
  const result = await service.renew();
  assert.equal(result.targets.find((target) => target.role === 'sites').days, 30);
  assert.equal(result.targets.find((target) => target.role === 'sites').due, true);
  assert.equal(result.targets.find((target) => target.role === 'apex').days, 31);
  assert.equal(result.targets.find((target) => target.role === 'apex').due, false);
  assert.equal(result.targets.find((target) => target.role === 'www').due, false);
  assert.equal(result.path, 'issue');
  assert.deepEqual(calls.find((item) => item[1] === 'ModifyHostsCertificate')[2].Hosts, ['*.demox.site']);
});

test('challenge cleanup failure does not hide a successful issuance flow', async () => {
  const warnings = [];
  const service = __private.createRenewService({
    config: config(),
    apis: {
      teo: async () => ({}),
      ssl: async () => ({}),
      dnspod: async (action) => {
        if (action === 'DeleteRecord') throw new Error('temporary DNS failure');
        return { RecordId: 1 };
      }
    },
    logger: { log() {}, warn: (...args) => warnings.push(args) }
  });
  await service.removeTxtRecord(1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][1], /temporary DNS failure/);
});


test('isScfDomainMissingError matches Domain.UnExist variants', () => {
  assert.equal(__private.isScfDomainMissingError(new Error('Domain.UnExist: 该域名未找到')), true);
  assert.equal(__private.isScfDomainMissingError(new Error('ResourceNotFound.Domain: missing')), true);
  assert.equal(__private.isScfDomainMissingError(new Error('自定义域名不存在')), true);
  assert.equal(__private.isScfDomainMissingError(new Error('FailedOperation: boom')), false);
});

test('resolveScfCustomDomain treats off/empty as disabled and defaults when unset', () => {
  assert.equal(__private.resolveScfCustomDomain(undefined), 'api.demox.site');
  assert.equal(__private.resolveScfCustomDomain(null), 'api.demox.site');
  assert.equal(__private.resolveScfCustomDomain(''), '');
  assert.equal(__private.resolveScfCustomDomain('off'), '');
  assert.equal(__private.resolveScfCustomDomain('NONE'), '');
  assert.equal(__private.resolveScfCustomDomain('api.other.site'), 'api.other.site');
});

test('Domain.UnExist on GetCustomDomain skips SCF without ALERT and keeps EdgeOne not-due path', async () => {
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const warnings = [];
  const calls = [];
  const service = __private.createRenewService({
    config: config(),
    apis: {
      teo: async (action) => {
        calls.push(['teo', action]);
        return {
          AccelerationDomains: [{
            DomainName: '*.demox.site',
            Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: future }] }
          }]
        };
      },
      scf: async (action) => {
        calls.push(['scf', action]);
        if (action === 'GetCustomDomain') throw new Error('Domain.UnExist: 该域名未找到');
        throw new Error(`unexpected scf ${action}`);
      },
      ssl: async () => { throw new Error('should not upload'); },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    logger: { log() {}, warn: (...args) => warnings.push(args.join(' ')) }
  });
  const result = await service.renew();
  assert.equal(result.renewed, false);
  assert.equal(result.reason, 'not_due');
  const api = result.targets.find((target) => target.role === 'api');
  assert.equal(api.present, false);
  assert.equal(api.due, false);
  assert.equal(calls.filter((item) => item[0] === 'scf' && item[1] === 'UpdateCustomDomain').length, 0);
  assert.ok(warnings.some((line) => /api domain missing/.test(line) && /Domain\.UnExist/.test(line)));
  assert.ok(!warnings.some((line) => /^ALERT /.test(line)));
});

test('Domain.UnExist does not ALERT through runRenewal', async () => {
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const logged = [];
  const result = await __private.runRenewal({}, {
    config: config(),
    apis: {
      teo: async () => ({
        AccelerationDomains: [{
          DomainName: '*.demox.site',
          Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: future }] }
        }]
      }),
      scf: async (action) => {
        if (action === 'GetCustomDomain') throw new Error('Domain.UnExist: 该域名未找到');
        throw new Error(`unexpected scf ${action}`);
      },
      ssl: async () => { throw new Error('should not upload'); },
      dnspod: async () => { throw new Error('should not write dns'); }
    },
    logger: {
      log: (...a) => logged.push(a.join(' ')),
      error: (...a) => logged.push(a.join(' ')),
      warn: (...a) => logged.push(a.join(' '))
    }
  });
  assert.equal(result.success, true);
  assert.equal(result.renewed, false);
  assert.ok(!logged.some((line) => /ALERT cert-renew failed/.test(line)));
  assert.ok(logged.some((line) => /api domain missing/.test(line)));
});

test('bindToScf Domain.UnExist returns domain_missing when not required', async () => {
  const warnings = [];
  const service = __private.createRenewService({
    config: config(),
    apis: {
      scf: async (action) => {
        if (action === 'GetCustomDomain') throw new Error('Domain.UnExist: gone');
        throw new Error(`unexpected ${action}`);
      },
      teo: async () => ({}),
      ssl: async () => ({}),
      dnspod: async () => ({})
    },
    logger: { log() {}, warn: (...args) => warnings.push(args.join(' ')) }
  });
  const result = await service.bindToScf('cert-x', { required: false });
  assert.deepEqual(result, { updated: false, reason: 'domain_missing' });
  assert.ok(warnings.some((line) => /api domain missing on bind/.test(line)));
});

// id / key / token 都是测试占位符，不是云上凭证。
const LOCAL_CREDS = { secretId: 'ek-local-id', secretKey: 'ek-signing-key', token: 'ek-session-token' };
const LIN_CREDS = { secretId: 'lin-temp-id', secretKey: 'lin-signing-key', token: 'lin-session-token' };

function serviceForHost(host) {
  return String(host || '').split('.')[0];
}

function signatureMatches(seen, creds) {
  const rebuilt = __private.buildSignedCloudRequest({
    secretId: creds.secretId,
    secretKey: creds.secretKey,
    token: creds.token,
    host: seen.host,
    service: serviceForHost(seen.host),
    action: seen.headers['X-TC-Action'],
    version: seen.headers['X-TC-Version'],
    region: seen.headers['X-TC-Region'],
    payload: JSON.parse(seen.body),
    timestamp: Number(seen.headers['X-TC-Timestamp'])
  });
  return rebuilt.headers.Authorization === seen.headers.Authorization && rebuilt.body === seen.body;
}

function renewalResponse(action) {
  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
  if (action === 'DescribeAccelerationDomains') {
    return {
      TotalCount: 3,
      AccelerationDomains: ['demox.site', 'www.demox.site', '*.demox.site'].map((DomainName) => ({
        DomainName,
        Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: soon }] }
      }))
    };
  }
  if (action === 'GetCustomDomain') return scfDomain({ certId: 'cert-old' });
  if (action === 'DescribeCertificate') {
    return {
      CertificateId: 'cert-old',
      Domain: '*.demox.site',
      SubjectAltName: ['*.demox.site', 'demox.site'],
      CertEndTime: soon,
      Status: 1
    };
  }
  if (action === 'DescribeCertificates') return { Certificates: [], TotalCount: 0 };
  if (action === 'CreateRecord') return { RecordId: 42 };
  if (action === 'DeleteRecord' || action === 'ModifyHostsCertificate' || action === 'UpdateCustomDomain') return {};
  if (action === 'UploadCertificate') return { CertificateId: 'cert-new' };
  throw new Error(`unexpected cloud action ${action}`);
}

function cloudBody(payload) {
  return JSON.stringify({ Response: payload });
}

function transport({ onAssume, respond } = {}) {
  const seen = [];
  async function request({ host, headers, body }) {
    const action = headers['X-TC-Action'];
    seen.push({ host, action, headers, body });
    if (action === 'AssumeRole') {
      if (onAssume) return onAssume(JSON.parse(body));
      return cloudBody({
        Credentials: {
          TmpSecretId: LIN_CREDS.secretId,
          TmpSecretKey: LIN_CREDS.secretKey,
          Token: LIN_CREDS.token
        },
        Expiration: '2030-01-01T00:00:00Z'
      });
    }
    if (respond) {
      const custom = respond({ action, headers, body });
      if (custom !== undefined) return custom;
    }
    if (action === 'UploadCertificate') {
      const lin = headers['X-TC-Token'] === LIN_CREDS.token;
      return cloudBody({ CertificateId: lin ? 'cert-lin' : 'cert-local' });
    }
    return cloudBody(renewalResponse(action));
  }
  return { request, seen };
}

function renewalAcme() {
  return {
    crypto: {
      createPrivateKey: async () => 'account-key',
      createCsr: async () => [Buffer.from('private-key'), 'csr']
    },
    Client: class Client {
      async auto(options) {
        const challenge = { type: 'dns-01' };
        await options.challengeCreateFn({ identifier: { value: 'demox.site' } }, challenge, 'txt-value');
        await options.challengeRemoveFn({}, challenge);
        return 'certificate';
      }
    }
  };
}

function runSplitRenew({ env, request, logger = { log() {}, warn() {}, error() {} }, force = true, clock }) {
  return __private.createRenewService({
    config: config(),
    credentials: { env, localCreds: LOCAL_CREDS, request },
    acmeClient: renewalAcme(),
    wait: async () => {},
    logger,
    clock
  }).renew({ force });
}

function assertSignedBy(item, creds) {
  const other = creds === LIN_CREDS ? LOCAL_CREDS : LIN_CREDS;
  assert.equal(signatureMatches(item, creds), true, item.action);
  assert.equal(signatureMatches(item, other), false, item.action);
  assert.equal(item.headers['X-TC-Token'], creds.token, item.action);
  assert.match(item.headers.Authorization, new RegExp(`Credential=${creds.secretId}/`));
}

test('易点 cert-renew uploads to 磷 SSL and binds EdgeOne with that CertId', async () => {
  const logs = [];
  const { request, seen } = transport();
  const result = await runSplitRenew({
    env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
    request,
    logger: {
      log: (line) => logs.push(String(line)),
      warn: (line) => logs.push(String(line)),
      error: (line) => logs.push(String(line))
    }
  });
  assert.equal(result.renewed, true);
  assert.equal(result.path, 'issue');
  assert.equal(result.newCertId, 'cert-lin');
  assert.equal(result.linCertId, 'cert-lin');
  assert.equal(result.ekCertId, 'cert-local');
  assert.equal(logs.join('\n').includes('private-key'), false);
  assert.equal(logs.join('\n').includes(LIN_CREDS.secretKey), false);
  assert.equal(logs.join('\n').includes(LIN_CREDS.token), false);

  const assume = seen.filter((item) => item.action === 'AssumeRole');
  assert.equal(assume.length, 1);
  const assumeBody = JSON.parse(assume[0].body);
  assert.equal(assumeBody.RoleArn, 'qcs::cam::uin/100021031865:roleName/demox-cert-dns-eo-role');
  assert.equal(assumeBody.RoleArn, __private.LIN_DNS_EO_ROLE_ARN);
  assert.equal(assumeBody.DurationSeconds, 7200);
  assert.equal(assumeBody.DurationSeconds, __private.LIN_DNS_EO_SESSION_SECONDS);
  assert.equal(assumeBody.RoleSessionName, 'demox-cert-renew');
  assert.equal(Object.hasOwn(assumeBody, 'Policy'), false);
  assert.equal(assume[0].host, 'sts.tencentcloudapi.com');
  assert.equal(assume[0].headers['X-TC-Action'], 'AssumeRole');
  assert.equal(signatureMatches(assume[0], LOCAL_CREDS), true);
  assert.equal(signatureMatches(assume[0], LIN_CREDS), false);
  assert.equal(assume[0].headers['X-TC-Token'], LOCAL_CREDS.token);
  assert.equal(seen[0].action, 'AssumeRole');

  const lane = {
    DescribeAccelerationDomains: 'lin',
    CreateRecord: 'lin',
    DeleteRecord: 'lin',
    ModifyHostsCertificate: 'lin',
    DescribeCertificate: 'local',
    DescribeCertificates: 'local',
    GetCustomDomain: 'local',
    UpdateCustomDomain: 'local'
  };
  for (const item of seen) {
    if (item.action === 'AssumeRole' || item.action === 'UploadCertificate') continue;
    const creds = lane[item.action] === 'lin' ? LIN_CREDS : LOCAL_CREDS;
    assert.equal(lane[item.action] === 'lin' || lane[item.action] === 'local', true, item.action);
    assertSignedBy(item, creds);
    assert.equal(item.action === 'DeleteCertificate' || item.action === 'DeployCertificate', false);
  }
  const uploads = seen.filter((item) => item.action === 'UploadCertificate');
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].host, 'ssl.tencentcloudapi.com');
  assert.equal(uploads[1].host, 'ssl.tencentcloudapi.com');
  assertSignedBy(uploads[0], LIN_CREDS);
  assertSignedBy(uploads[1], LOCAL_CREDS);
  const linUpload = JSON.parse(uploads[0].body);
  const ekUpload = JSON.parse(uploads[1].body);
  assert.deepEqual(linUpload, ekUpload);
  assert.equal(linUpload.Repeatable, true);
  assert.equal(Object.hasOwn(linUpload, 'Tags'), false);
  assert.equal(linUpload.CertificatePublicKey, 'certificate');
  assert.equal(seen.some((item) => item.host === 'ssl.tencentcloudapi.com' && item.action !== 'UploadCertificate' && item.headers['X-TC-Token'] === LIN_CREDS.token), false);
  const modify = seen.find((item) => item.action === 'ModifyHostsCertificate');
  const update = seen.find((item) => item.action === 'UpdateCustomDomain');
  const create = seen.find((item) => item.action === 'CreateRecord');
  assert.equal(modify.host, 'teo.tencentcloudapi.com');
  assert.deepEqual(JSON.parse(modify.body).Hosts, ['*.demox.site', 'demox.site']);
  assert.deepEqual(JSON.parse(modify.body).ServerCertInfo, [{ CertId: 'cert-lin' }]);
  assert.equal(create.host, 'dnspod.tencentcloudapi.com');
  assert.equal(JSON.parse(create.body).Domain, 'demox.site');
  assert.equal(update.host, 'scf.tencentcloudapi.com');
  assert.equal(JSON.parse(update.body).CertConfig.CertificateId, 'cert-local');
  assert.equal(seen.filter((item) => item.action === 'CreateRecord').every((item) => item.headers['X-TC-Token'] === LIN_CREDS.token), true);
  assert.equal(seen.filter((item) => item.action === 'UpdateCustomDomain').every((item) => item.headers['X-TC-Token'] === LOCAL_CREDS.token), true);
});

test('function-api and the user pool do not AssumeRole and sign DNS and EdgeOne with the local role', async () => {
  for (const name of ['demox-function-api', 'demox-user-nodejs', '']) {
    const { request, seen } = transport({
      onAssume() {
        throw new Error('AssumeRole must not run');
      }
    });
    const result = await runSplitRenew({
      env: { SCF_FUNCTIONNAME: name },
      request
    });
    assert.equal(result.renewed, true, name || '(empty)');
    assert.equal(result.newCertId, 'cert-local', name || '(empty)');
    assert.equal(seen.some((item) => item.action === 'AssumeRole'), false, name || '(empty)');
    assert.equal(seen.filter((item) => item.action === 'UploadCertificate').length, 1, name || '(empty)');
    const modify = seen.find((item) => item.action === 'ModifyHostsCertificate');
    const update = seen.find((item) => item.action === 'UpdateCustomDomain');
    assert.equal(JSON.parse(modify.body).ServerCertInfo[0].CertId, 'cert-local', name || '(empty)');
    assert.equal(JSON.parse(update.body).CertConfig.CertificateId, 'cert-local', name || '(empty)');
    for (const item of seen) {
      assert.equal(signatureMatches(item, LOCAL_CREDS), true, `${name}:${item.action}`);
      assert.equal(signatureMatches(item, LIN_CREDS), false, `${name}:${item.action}`);
      assert.equal(item.headers['X-TC-Token'], LOCAL_CREDS.token);
    }
  }
});

test('AssumeRole denial fails closed and does not echo credential material', async () => {
  const logs = [];
  const { request, seen } = transport({
    onAssume() {
      return cloudBody({ Error: { Code: 'AccessDenied', Message: `do-not-leak ${LOCAL_CREDS.secretKey} ${LOCAL_CREDS.token}` } });
    }
  });
  await assert.rejects(
    () => __private.runRenewal({ force: true }, {
      config: config(),
      credentials: {
        env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
        localCreds: LOCAL_CREDS,
        request
      },
      acmeClient: renewalAcme(),
      wait: async () => {},
      logger: {
        log: (...args) => logs.push(args.join(' ')),
        warn: (...args) => logs.push(args.join(' ')),
        error: (...args) => logs.push(args.join(' '))
      }
    }),
    (error) => {
      assert.equal(error.code, 'CERT_RENEW_FAILED');
      assert.match(error.message, /step=assume-lin/);
      assert.match(error.message, /AssumeRole 失败: AccessDenied/);
      assert.equal(error.message.includes(LOCAL_CREDS.secretKey), false);
      assert.equal(error.message.includes(LOCAL_CREDS.token), false);
      assert.equal(error.message.includes('do-not-leak'), false);
      return true;
    }
  );
  assert.deepEqual(seen.map((item) => item.action), ['AssumeRole']);
  assert.equal(logs.join('\n').includes(LOCAL_CREDS.secretKey), false);
  assert.equal(logs.join('\n').includes(LOCAL_CREDS.token), false);
});

test('credential lanes and AssumeRole constants stay on the 磷 DNS/EO role', () => {
  assert.equal(__private.LIN_DNS_EO_ROLE_ARN, 'qcs::cam::uin/100021031865:roleName/demox-cert-dns-eo-role');
  assert.equal(__private.LIN_DNS_EO_SESSION_SECONDS, 7200);
  assert.equal(__private.LIN_SSL_UPLOAD_ACTION, 'UploadCertificate');
  assert.deepEqual(__private.CREDENTIAL_LANE, { dnspod: 'lin', teo: 'lin', ssl: 'local', scf: 'local' });
  assert.equal(__private.usesLinAssumeRole({ SCF_FUNCTIONNAME: 'demox-cert-renew' }), true);
  assert.equal(__private.usesLinAssumeRole({ SCF_FUNCTIONNAME: 'demox-function-api' }), false);
  assert.equal(__private.usesLinAssumeRole({}), false);
});

test('磷 SSL client rejects Describe, delete, and deploy before any request', async () => {
  const { request, seen } = transport();
  const apis = __private.createApis({
    env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
    localCreds: LOCAL_CREDS,
    request
  });
  for (const action of ['DescribeCertificates', 'DescribeCertificate', 'DeleteCertificate', 'DeployCertificate']) {
    assert.throws(() => apis.sslLin(action, { CertificateId: 'cert-x' }), (error) => {
      assert.equal(error.code, 'CERT_LIN_SSL_ACTION_DENIED');
      assert.match(error.message, new RegExp(`不允许调用 ssl:${action}`));
      return true;
    });
  }
  assert.equal(seen.length, 0);
  const uploaded = await apis.sslLin('UploadCertificate', {
    CertificatePublicKey: 'certificate',
    CertificatePrivateKey: 'private-key'
  });
  assert.equal(uploaded.CertificateId, 'cert-lin');
  assert.deepEqual(seen.map((item) => item.action), ['AssumeRole', 'UploadCertificate']);
  assertSignedBy(seen[1], LIN_CREDS);
});

function renewalFailure(request) {
  const logs = [];
  return __private.runRenewal({ force: true }, {
    config: config(),
    credentials: {
      env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
      localCreds: LOCAL_CREDS,
      request
    },
    acmeClient: renewalAcme(),
    wait: async () => {},
    logger: {
      log: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(args.join(' ')),
      error: (...args) => logs.push(args.join(' '))
    }
  }).then(() => {
    throw new Error('expected renewal to fail');
  }, (error) => ({ error, logs }));
}

test('磷 SSL upload failure does not bind EdgeOne with an 易点 CertId', async () => {
  const { request, seen } = transport({
    respond({ action, headers }) {
      if (action === 'UploadCertificate' && headers['X-TC-Token'] === LIN_CREDS.token) {
        return cloudBody({ Error: { Code: 'UnauthorizedOperation', Message: 'ssl:UploadCertificate is not authorized' } });
      }
      return undefined;
    }
  });
  const { error, logs } = await renewalFailure(request);
  assert.equal(error.code, 'CERT_RENEW_FAILED');
  assert.equal(error.step, 'upload-ssl-lin');
  assert.match(error.message, /step=upload-ssl-lin/);
  assert.match(error.message, /未绑定 EdgeOne/);
  assert.match(error.message, /也不会改用易点 CertId/);
  assert.match(error.message, /UnauthorizedOperation/);
  assert.equal(error.message.includes('private-key'), false);
  assert.equal(error.message.includes(LOCAL_CREDS.secretKey), false);
  assert.equal(error.message.includes(LIN_CREDS.secretKey), false);
  assert.equal(logs.join('\n').includes('private-key'), false);
  assert.equal(seen.some((item) => item.action === 'ModifyHostsCertificate'), false);
  assert.equal(seen.some((item) => item.action === 'UpdateCustomDomain'), false);
  assert.equal(seen.some((item) => item.action === 'UploadCertificate' && item.headers['X-TC-Token'] === LOCAL_CREDS.token), false);
  assert.equal(seen.filter((item) => item.action === 'UploadCertificate' && item.headers['X-TC-Token'] === LIN_CREDS.token).length, 1);
});

test('磷 upload without CertificateId does not fall back to CertId or an 易点 id', async () => {
  const { request, seen } = transport({
    respond({ action, headers }) {
      if (action === 'UploadCertificate' && headers['X-TC-Token'] === LIN_CREDS.token) {
        return cloudBody({ CertId: 'cert-ek-lookalike' });
      }
      return undefined;
    }
  });
  const { error } = await renewalFailure(request);
  assert.equal(error.code, 'CERT_RENEW_FAILED');
  assert.equal(error.step, 'upload-ssl-lin');
  assert.match(error.message, /没有返回 CertificateId/);
  assert.equal(error.message.includes('cert-ek-lookalike'), false);
  assert.equal(seen.some((item) => item.action === 'ModifyHostsCertificate'), false);
  assert.equal(seen.some((item) => item.action === 'UpdateCustomDomain'), false);
  assert.equal(seen.some((item) => item.action === 'UploadCertificate' && item.headers['X-TC-Token'] === LOCAL_CREDS.token), false);
  assert.equal(JSON.stringify(seen).includes('cert-ek-lookalike'), false);
});

function reusableEkCertificate() {
  return {
    CertificateId: 'cert-ek-recent',
    Domain: '*.demox.site',
    SubjectAltName: ['*.demox.site', 'demox.site'],
    CertBeginTime: '2026-12-02T00:00:00Z',
    CertEndTime: '2027-03-04T00:00:00Z',
    Status: 1
  };
}

test('a reusable 易点 SSL cert is not passed to EdgeOne', async () => {
  const logs = [];
  const { request, seen } = transport({
    respond({ action }) {
      if (action === 'DescribeCertificates') {
        return cloudBody({ Certificates: [reusableEkCertificate()], TotalCount: 1 });
      }
      return undefined;
    }
  });
  const result = await runSplitRenew({
    env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
    request,
    clock: () => Date.parse('2026-12-04T00:00:00Z'),
    logger: { log: (line) => logs.push(String(line)), warn() {}, error() {} }
  });
  assert.equal(result.path, 'issue');
  assert.equal(result.linCertId, 'cert-lin');
  assert.equal(result.ekCertId, 'cert-ek-recent');
  assert.match(logs.join('\n'), /skip-ek-cert-for-edgeone certificateId=cert-ek-recent/);
  const uploads = seen.filter((item) => item.action === 'UploadCertificate');
  assert.equal(uploads.length, 1);
  assertSignedBy(uploads[0], LIN_CREDS);
  const modify = JSON.parse(seen.find((item) => item.action === 'ModifyHostsCertificate').body);
  assert.deepEqual(modify.ServerCertInfo, [{ CertId: 'cert-lin' }]);
  assert.equal(JSON.stringify(modify).includes('cert-ek-recent'), false);
  const update = JSON.parse(seen.find((item) => item.action === 'UpdateCustomDomain').body);
  assert.equal(update.CertConfig.CertificateId, 'cert-ek-recent');
  assert.equal(update.CertConfig.CertificateId === 'cert-lin', false);
});

test('an EdgeOne CertId already on the writable hosts is not uploaded again and is not bound to SCF', async () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const soon = new Date(now + 10 * 86_400_000).toISOString();
  const fresh = new Date(now + 89 * 86_400_000).toISOString();
  const logs = [];
  const { request, seen } = transport({
    respond({ action }) {
      if (action === 'DescribeAccelerationDomains') {
        return cloudBody({
          TotalCount: 3,
          AccelerationDomains: [
            { DomainName: 'demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-lin-on-edge', ExpireTime: fresh }] } },
            { DomainName: 'www.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-www', ExpireTime: fresh }] } },
            { DomainName: '*.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-lin-on-edge', ExpireTime: fresh }] } }
          ]
        });
      }
      if (action === 'DescribeCertificate') {
        return cloudBody({
          CertificateId: 'cert-old',
          Domain: '*.demox.site',
          SubjectAltName: ['*.demox.site', 'demox.site'],
          CertEndTime: soon,
          Status: 1
        });
      }
      return undefined;
    }
  });
  const result = await runSplitRenew({
    env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
    request,
    clock: () => now,
    logger: { log: (line) => logs.push(String(line)), warn() {}, error() {} }
  });
  assert.equal(result.path, 'issue');
  assert.equal(result.linCertId, 'cert-lin-on-edge');
  assert.equal(result.ekCertId, 'cert-local');
  assert.equal(result.edgeone.reason, 'already_bound');
  assert.match(logs.join('\n'), /skip-lin-cert-for-scf certificateId=cert-lin-on-edge/);
  const uploads = seen.filter((item) => item.action === 'UploadCertificate');
  assert.equal(uploads.length, 1);
  assertSignedBy(uploads[0], LOCAL_CREDS);
  assert.equal(seen.some((item) => item.action === 'ModifyHostsCertificate'), false);
  const update = JSON.parse(seen.find((item) => item.action === 'UpdateCustomDomain').body);
  assert.equal(update.CertConfig.CertificateId, 'cert-local');
  assert.equal(JSON.stringify(update).includes('cert-lin-on-edge'), false);
  assert.equal(seen.some((item) => item.host === 'ssl.tencentcloudapi.com' && item.action.startsWith('Describe') && item.headers['X-TC-Token'] === LIN_CREDS.token), false);
});

test('a 磷 cert id seen only on the wildcard host is not assumed to cover apex or sent to SCF', async () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const soon = new Date(now + 10 * 86_400_000).toISOString();
  const fresh = new Date(now + 89 * 86_400_000).toISOString();
  const { request, seen } = transport({
    respond({ action }) {
      if (action === 'DescribeAccelerationDomains') {
        return cloudBody({
          TotalCount: 3,
          AccelerationDomains: [
            { DomainName: 'demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-old', ExpireTime: soon }] } },
            { DomainName: 'www.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-www', ExpireTime: fresh }] } },
            { DomainName: '*.demox.site', Certificate: { List: [{ Type: 'upload', CertId: 'cert-lin-on-edge', ExpireTime: fresh }] } }
          ]
        });
      }
      if (action === 'DescribeCertificate') {
        return cloudBody({
          CertificateId: 'cert-old',
          Domain: 'api.demox.site',
          SubjectAltName: ['api.demox.site'],
          CertEndTime: soon,
          Status: 1
        });
      }
      return undefined;
    }
  });
  const result = await runSplitRenew({
    env: { SCF_FUNCTIONNAME: 'demox-cert-renew' },
    request,
    clock: () => now,
    force: false
  });
  assert.equal(result.linCertId, 'cert-lin');
  assert.equal(result.ekCertId, 'cert-local');
  const uploads = seen.filter((item) => item.action === 'UploadCertificate');
  assert.deepEqual(uploads.map((item) => item.headers['X-TC-Token']), [LIN_CREDS.token, LOCAL_CREDS.token]);
  const modify = JSON.parse(seen.find((item) => item.action === 'ModifyHostsCertificate').body);
  assert.deepEqual(modify.Hosts, ['demox.site']);
  assert.deepEqual(modify.ServerCertInfo, [{ CertId: 'cert-lin' }]);
  assert.equal(JSON.stringify(modify).includes('cert-lin-on-edge'), false);
  assert.equal(JSON.stringify(modify).includes('cert-local'), false);
  const update = JSON.parse(seen.find((item) => item.action === 'UpdateCustomDomain').body);
  assert.equal(update.CertConfig.CertificateId, 'cert-local');
  assert.equal(JSON.stringify(update).includes('cert-lin-on-edge'), false);
  assert.equal(seen.some((item) => item.host === 'ssl.tencentcloudapi.com' && item.action.startsWith('Describe') && item.headers['X-TC-Token'] === LIN_CREDS.token), false);
});
