import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { CostApp } from './cost/CostApp'
import { OverviewApp } from './overview/OverviewApp'
import './styles.css'

const rootEl = document.getElementById('root')
if (!rootEl) throw new Error('缺少 #root 挂载节点')

createRoot(rootEl).render(
  <StrictMode>
    {location.hash === '#cost' ? <CostApp /> : location.hash === '#overview' ? <OverviewApp /> : <App />}
  </StrictMode>
)
