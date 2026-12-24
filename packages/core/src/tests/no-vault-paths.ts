import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A computer that runs the tests can itself be connected to the credential
// vault. Without these, a test or a child process it starts would find that
// connection in the default place and ask the real vault. The folder never
// exists, so every test starts without a connection unless it sets its own.
// A test that passes an environment of its own has to add these to it.
const NO_VAULT = join(tmpdir(), `anthropic-auth-core-no-vault-${process.pid}`)
export const noVaultPaths = {
  OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
    NO_VAULT,
    'opencode-enrollment.json',
  ),
  PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
    NO_VAULT,
    'pi-enrollment.json',
  ),
  OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE: join(
    NO_VAULT,
    'connection.json',
  ),
}
