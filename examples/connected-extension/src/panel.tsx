import { AgentChat } from '@uncage/react-ui';
import '@uncage/react-ui/styles.css';
import { createRoot } from 'react-dom/client';
import { createPanelClient } from './panel-client';

/**
 * The side panel: `@uncage/react-ui`'s AgentChat on the site's hub, signed in with the site's cookie
 * (see panel-client.ts). With no computer on the account it shows "Connect your computer" (the
 * command runs on the computer; pairing always happens there).
 */
const client = createPanelClient(__HUB__);

createRoot(document.getElementById('root')!).render(
  <div style={{ height: '100%' }}>
    <AgentChat client={client} />
  </div>,
);
