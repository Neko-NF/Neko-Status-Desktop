import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

export const random = bytes => randomBytes(bytes).toString('hex');

export async function seed(root, databaseURL) {
  const fromServer = createRequire(join(root, 'package.json'));
  const { PrismaClient } = fromServer('@prisma/client');
  const client = new PrismaClient({ datasourceUrl: databaseURL, log: [] });
  const values = { user: 'fixture' + random(6), password: random(20), fingerprint: random(32),
    key: random(16), conflict: random(16), unbound: random(16) };
  const other = random(32);
  try {
    const { id: ownerId } = await client.user.create({
      data: { username: values.user, password: await fromServer('bcryptjs').hash(values.password, 8) },
    });
    const create = (verification, deviceFingerprint) => client.device.create({ data: {
      ownerId, verification, deviceFingerprint, name: 'Fixture', platform: 'Windows', purpose: 'status',
    } });
    const paired = await create(values.key, values.fingerprint);
    const conflict = await create(values.conflict, other);
    const free = await create(values.unbound, null);
    const startTime = new Date(Date.now() - 15_000);
    const seedLog = await client.statusLog.create({ data: { deviceId: conflict.id, appName: 'Reserved' } });
    const seedHistory = await client.appUsageHistory.create({ data: {
      deviceId: conflict.id, appName: 'Reserved', startTime, endTime: new Date(), duration: 15,
    } });
    async function verify(c) {
      const get = ({ id }) => client.device.findUniqueOrThrow({ where: { id } });
      const bound = await get(paired);
      const logs = await client.statusLog.findMany({ where: { deviceId: bound.id }, orderBy: { lastUpdate: 'desc' } });
      const payloads = logs.map(log => JSON.parse(log.rawPayload));
      const exits = await client.clientLifecycleEvent.findMany({ where: { deviceId: bound.id } });
      const stored = bound.screenshotPath;
      const png = /^\/uploads\/screenshots\/[0-9]+\/[0-9]+\/screenshot_[0-9]+\.png$/.test(stored)
        ? await readFile(join(root, 'public', stored)) : null;

      return {
        loginAndPair: c.logins > 0 && c.exchanges === c.logins && c.logouts === c.logins && c.paired > 0 &&
          await client.desktopRefreshSession.count({ where: { revokedAt: null } }) === 0,
        noTakeover: c.conflicting > 0 && c.takeovers === 0 && bound.deviceFingerprint === values.fingerprint &&
          (await get(conflict)).deviceFingerprint === other &&
          await client.statusLog.count({ where: { id: seedLog.id, deviceId: conflict.id, appName: 'Reserved' } }) === 1 &&
          await client.appUsageHistory.count({ where: { id: seedHistory.id, deviceId: conflict.id } }) === 1,
        notBound: c.unbound > 0 && (await get(free)).deviceFingerprint === null,
        reports: c.reports >= 2 && payloads.length > 0,
        noKeyStored: payloads.every(p => !Object.hasOwn(p, 'deviceKey') && !JSON.stringify(p).includes(values.key)),
        retainedMosaic: !!png && c.images > 0 && c.laterPlain > 0 && stored === payloads[0]?.screenshotUrl &&
          png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
          png.readUInt32BE(16) === 16 && png.readUInt32BE(20) === 10,
        scopedExit: c.exits === 1 && exits.length === 1 && exits[0].runtimeSessionId === payloads[0]?.runtimeSessionId &&
          exits[0].eventType === 'client_exit' && exits[0].reason === 'user_requested',
        noDiagnostics: await client.diagnosticReport.count() === 0,
      };
    }
    return { values, verify, close: () => client.$disconnect() };
  } catch (error) {
    await client.$disconnect();
    throw error;
  }
}
