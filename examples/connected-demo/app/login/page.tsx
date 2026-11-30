import { isPublicDemo } from '../../lib/config.ts';
import { safeNext } from '../../lib/session-utils.ts';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string }> }) {
  const { next, error } = await searchParams;
  const publicDemo = isPublicDemo();
  return (
    <form className="demo-login" action="/auth/login" method="post">
      <h1>{publicDemo ? 'Try the demo' : 'Demo sign-in'}</h1>
      <p>{publicDemo
        ? 'This temporary site assigns you a guest name and remembers it in this browser.'
        : 'Anyone who can reach this demo can sign in with any username. Use real authentication on your own site.'}</p>
      <input type="hidden" name="next" value={safeNext(next)} />
      {!publicDemo && (
        <label>
          Username
          <input name="username" autoComplete="username" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,31}" />
        </label>
      )}
      {error && <p role="alert">Use up to 32 letters, digits, underscores or hyphens.</p>}
      <button type="submit">{publicDemo ? 'Continue as guest' : 'Sign in'}</button>
    </form>
  );
}
