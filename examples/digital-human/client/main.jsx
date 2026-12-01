import { localizePage } from "./i18n.mjs"
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import './styles.css'

localizePage()

createRoot(document.getElementById('root')).render(<App />)
