/**
 * Create (or reset the password of) a tool admin who signs in with username + password.
 *   TOOL_ADMIN_PASSWORD='…' tsx --env-file=.env scripts/create-tool-admin.ts <username> [display name]
 * The password comes from the environment so it never shows up in the process list or shell history files.
 * Without a script run, an admin can also sign in with an admin access code (API_TOKENS) and add users on /users.
 */
import { createDb, hashPassword } from '@seedingsys/db';
import { PASSWORD, USERNAME } from '@seedingsys/contracts';

async function main() {
  const username = USERNAME.parse(process.argv[2] ?? '');
  const displayName = process.argv.slice(3).join(' ').trim() || username;
  const password = PASSWORD.parse(process.env.TOOL_ADMIN_PASSWORD ?? '');
  const db = createDb();
  try {
    const passwordHash = await hashPassword(password);
    const user = await db.toolUser.upsert({ where: { username },
      create: { username, displayName, passwordHash, role: 'ADMIN' },
      update: { passwordHash, role: 'ADMIN', disabled: false } });
    await db.toolSession.deleteMany({ where: { userId: user.id } });
    console.log(`Admin "${user.username}" is ready.`);
  } finally {
    await db.$disconnect();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
