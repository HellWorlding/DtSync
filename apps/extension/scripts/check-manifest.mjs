// 빌드한 manifest가 필요한 권한만 선언했는지 확인한다. 권한을 늘리면 이 목록과 리뷰를 함께 바꾼다.
import { readFileSync } from 'node:fs';

const ALLOWED = ['identity', 'storage', 'contextMenus', 'alarms', 'notifications'];
const manifest = JSON.parse(readFileSync(new URL('../.output/chrome-mv3/manifest.json', import.meta.url), 'utf8'));
const problems = [];
if (JSON.stringify(manifest.permissions) !== JSON.stringify(ALLOWED)) problems.push(`permissions ${JSON.stringify(manifest.permissions)}`);
for (const key of ['host_permissions', 'optional_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable']) {
  if (manifest[key]) problems.push(`${key} 선언됨`);
}
if (problems.length) {
  console.error(`manifest 권한 검사 실패: ${problems.join(', ')}`);
  process.exit(1);
}
console.log(`manifest 권한: ${ALLOWED.join(', ')}`);
