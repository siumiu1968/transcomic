import { createRoot, type Root } from 'react-dom/client'
import App from './App'
import base from './index.css?inline'
import styles from './App.css?inline'
import reader from './Reader.css?inline'
import controls from './Controls.css?inline'
import search from './SearchFilters.css?inline'
import motion from './motion.css?inline'
import androidStyles from './Android.css?inline'

class TransComicWorkspace extends HTMLElement {
  private view?: Root
  connectedCallback() {
    if (this.hasAttribute('embedded')) {
      // Cached Translate tabs from the transition release still request this tag.
      const destination=new URL('/transcomic/',location.origin)
      for (const key of ['view','source','book','read','q','page','shelf']) {
        const value = new URLSearchParams(location.search).get(key)
        if(value) destination.searchParams.set(key,value.slice(0,100))
      }
      if(location.pathname.startsWith('/translate/'))location.replace(destination.href)
      return
    }
    if (this.view) return
    const shadow = this.shadowRoot ?? this.attachShadow({mode:'open'})
    const skin = document.createElement('style')
    const android = /TransComicAndroid\//.test(navigator.userAgent)
    skin.textContent = base + styles + reader + controls + search + motion + (android ? androidStyles : '')
    const container = document.createElement('div')
    shadow.replaceChildren(skin, container)
    this.view = createRoot(container)
    this.view.render(<App android={android}/>)
  }
  disconnectedCallback() {
    const previous = this.view
    this.view = undefined
    queueMicrotask(()=>previous?.unmount())
  }
}
if(!customElements.get('transcomic-workspace')) customElements.define('transcomic-workspace',TransComicWorkspace)
