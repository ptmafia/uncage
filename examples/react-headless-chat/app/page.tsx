'use client';

import dynamic from 'next/dynamic';

// The chat keeps state in the browser (localStorage, page visibility): render it on the client only.
const App = dynamic(() => import('./Chat').then((m) => m.App), { ssr: false });

export default function Page() {
  return <App />;
}
