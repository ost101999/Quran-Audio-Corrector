import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import TrackerMushafView from './TrackerMushafView';
import './index.css';

const isTrackerWindow = window.correctorAPI?.windowRole === 'tracker';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isTrackerWindow ? <TrackerMushafView /> : <App />}
  </React.StrictMode>
);
