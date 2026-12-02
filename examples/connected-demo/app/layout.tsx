import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { isPublicDemo } from '../lib/config.ts';
import { currentUser } from '../lib/session.ts';
import { DemoClient, SignOut } from './chat.tsx';
import '@uncage/react-ui/styles.css';
import './demo.css';

export const metadata: Metadata = { title: 'Uncage Connected Demo' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  return (
    <html lang="en">
      <body>
        <DemoClient userId={user?.id}>
          <header className="demo-nav">
            <a className="demo-brand" href="/">Uncage Connected Demo</a>
            <nav aria-label="Site">
              <a href="/">Chat</a>
              <a href="/machines">Computers</a>
            </nav>
            {user ? (
              isPublicDemo()
                ? <span className="demo-user" data-testid="demo-user">{user.name}</span>
                : <SignOut name={user.name} />
            ) : <a className="demo-user" href="/login">Sign in</a>}
          </header>
          <main className="demo-main">{children}</main>
        </DemoClient>
      </body>
    </html>
  );
}
