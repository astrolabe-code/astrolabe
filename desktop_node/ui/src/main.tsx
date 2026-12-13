import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import { applyPrefs, readPrefs } from './lib/uiPrefs'

applyPrefs(readPrefs())
import './styles/index.css'
import './app.css'

document.documentElement.dataset.theme = 'plain'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
