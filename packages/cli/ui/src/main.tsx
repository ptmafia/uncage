import { createRoot } from 'react-dom/client';
import '@uncage/react-ui/styles.css';
import './app.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
