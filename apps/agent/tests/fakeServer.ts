import { randomBytes, randomUUID } from 'node:crypto';
import { AgentApiError, type AgentApi, type ServerProject } from '../src/api';

/** SQL 계약(exchange_agent_pairing_code 등)을 흉내 내는 가상 서버. */
export function fakeServer() {
  const codes = new Map<string, { used: boolean; expired: boolean }>();
  const devices = new Map<string, { secret: string; name: string; revoked: boolean; projects: ServerProject[] }>();
  const calls: string[] = [];
  function auth(deviceId: string, secret: string) {
    const device = devices.get(deviceId);
    if (!device || device.secret !== secret || device.revoked) throw new AgentApiError('DEVICE_UNAUTHORIZED');
    return device;
  }
  const api: AgentApi = {
    async exchange(code, name) {
      calls.push(`exchange ${code}`);
      await Promise.resolve();
      const entry = codes.get(code);
      if (!entry || entry.used || entry.expired) throw new AgentApiError('INVALID_CODE');
      entry.used = true;
      const id = randomUUID();
      const secret = randomBytes(32).toString('hex');
      devices.set(id, { secret, name, revoked: false, projects: [] });
      return { device_id: id, device_secret: secret };
    },
    async whoami(deviceId, secret) {
      calls.push('whoami');
      const device = auth(deviceId, secret);
      return { id: deviceId, name: device.name, projects: [...device.projects] };
    },
    async addProject(deviceId, secret, alias) {
      calls.push(`add ${alias}`);
      const device = auth(deviceId, secret);
      if (!alias || /[/\\\n]/.test(alias) || alias.startsWith('.')) throw new AgentApiError('INVALID_ALIAS');
      if (device.projects.some(project => project.alias === alias)) throw new AgentApiError('ALIAS_TAKEN');
      const project = { id: randomUUID(), alias, created_at: new Date().toISOString() };
      device.projects.push(project);
      return project;
    },
    async removeProject(deviceId, secret, projectId) {
      calls.push(`remove ${projectId}`);
      const device = auth(deviceId, secret);
      const before = device.projects.length;
      device.projects = device.projects.filter(project => project.id !== projectId);
      return device.projects.length < before;
    },
    // 작업 RPC는 runner.test.ts의 가짜가 다룬다.
    claimJob: async () => null,
    startJob: async () => { throw new AgentApiError('SERVER'); },
    renewJob: async () => { throw new AgentApiError('SERVER'); },
    finishJob: async () => { throw new AgentApiError('SERVER'); },
  };
  return {
    api, calls, devices,
    issue(code: string, expired = false) { codes.set(code, { used: false, expired }); },
  };
}
