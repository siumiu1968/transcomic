import { useLayoutEffect, useState, type RefObject } from 'react'

// Keep the last visible state through exit, including a selection count.
// Only wait for the panel's own transitions, never a child's progress spinner.
export function usePresence<T extends boolean|number|string>(value:T,ref:RefObject<HTMLElement|null>){
  const [retained,setRetained]=useState(value)
  if(value&&value!==retained)setRetained(value)
  useLayoutEffect(()=>{
    if(value||!retained)return
    const effects=ref.current?.getAnimations?.()??[]
    let cancelled=false
    void Promise.allSettled(effects.map(effect=>effect.finished)).then(()=>{
      if(!cancelled)setRetained(value)
    })
    return ()=>{cancelled=true}
  },[value,retained,ref])
  return value||retained
}

const stagger = '.card,.resume>button,.job,.chapter'
const title = [
  '.splash-content h1','.splash .searchbox','.quick','.title-line','.search-head','.results-title',
  '.section-head','.detail-back','.description h1','.byline','.synopsis','.detail-actions',
  '.chapter-heading','.chapter-toolbar','.empty',
].join(',')
const targets = stagger + ',' + title
const ease = 'cubic-bezier(.16,1,.3,1)'

// Match the Anime catalogue timing, scoped to this workspace's shadow tree.
// Animate new content once. Polling the same jobs or loading covers shouldn't
// restart a whole shelf, and the underlying CSS never hides unobserved cards.
export function useMotion(root: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const host = root.current
    if (!host?.animate || !window.IntersectionObserver) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const played = new WeakSet<Element>()
    const running = new Map<Element, Animation>()
    function play(el: Element, frames: Keyframe[], duration: number, delay=0, easing=ease) {
      if (reduced.matches) return
      running.get(el)?.cancel()
      const effect = el.animate(frames, { duration, delay, easing, fill:'backwards' })
      running.set(el, effect)
      effect.onfinish = effect.oncancel = () => {
        if (running.get(el)===effect) running.delete(el)
      }
    }
    function reveal(batch: Element[]) {
      const compact = innerWidth <= 900
      let cards=0, heads=0, rows=0, chapterRow=-1, previousTop=-Infinity
      const count = batch.filter(el => el.matches('.card,.resume>button')).length
      const step = Math.min(compact ? 34 : 40, 480 / Math.max(1, count-1))
      for (const el of batch) {
        if (played.has(el)) continue
        played.add(el)
        observer.unobserve(el)
        el.removeAttribute('data-entering')
        if (reduced.matches || el.matches('[data-returned],:focus-within')) continue
        if (el.matches('.chapter')) {
          const top = el.getBoundingClientRect().top
          if (top > previousTop + 1) chapterRow++
          previousTop = top
          play(el, [{ opacity:0, translate:'0 14px' }, { opacity:1, translate:'0 0' }],
            420, Math.min(chapterRow * 55, 220), 'cubic-bezier(.22,.68,.25,1)')
          continue
        }
        const job = el.matches('.job')
        const card = el.matches('.card,.resume>button')
        const delay = job ? Math.min(180,rows++ * 22) :
          card ? Math.round(cards++ * step) : Math.min(165,heads++ * (compact ? 45 : 55))
        // Cancelling a moving toolbar on pointerdown can move the button out
        // from under the pointer before click. Fade in these controls in place.
        const lift = el.matches('.quick,.search-head') ? 0 : job ? 9 : card ? 16 : compact ? 14 : 20
        play(el, [
          { opacity:0, translate:'0 '+lift+'px', scale:card ? '.966' : '1' },
          { opacity:1, translate:'0 0', scale:'1' },
        ], job ? 340 : card ? 440 : 540, delay)
      }
    }
    const observer = new IntersectionObserver(entries => {
      const visible = entries.filter(e => e.isIntersecting && e.target.isConnected)
      visible.sort((a,b)=>a.boundingClientRect.top-b.boundingClientRect.top || a.boundingClientRect.left-b.boundingClientRect.left)
      reveal(visible.map(e=>e.target))
    })
    function visit(node: Node, batch: Set<Element>, add: boolean) {
      if (!(node instanceof Element)) return
      const register = (el: Element) => {
        if (!add) { batch.delete(el); observer.unobserve(el); el.removeAttribute('data-entering'); running.get(el)?.cancel() }
        else if (!played.has(el)) batch.add(el)
      }
      if (node.matches(targets)) register(node)
      node.querySelectorAll(targets).forEach(register)
    }
    // IntersectionObserver runs after paint. Start the first viewport during
    // the DOM commit, so a freshly mounted grid never flashes at full opacity.
    function enter(nodes: Set<Element>) {
      if (reduced.matches) { nodes.forEach(el=>played.add(el)); return }
      const visible: Element[] = []
      const bounds = new Map<Element, DOMRect>()
      for (const el of nodes) {
        if (!el.isConnected) continue
        const box = el.getBoundingClientRect()
        const rail = el.closest('.carousel')
        if (rail && !bounds.has(rail)) bounds.set(rail,rail.getBoundingClientRect())
        const clip = rail && bounds.get(rail)
        if (box.bottom>0 && box.top<innerHeight && box.right>(clip?.left??0) && box.left<(clip?.right??innerWidth)) {
          visible.push(el)
        } else {
          // Keep new rows from flashing at full opacity before the observer runs.
          if (el.matches('.chapter')) el.setAttribute('data-entering','')
          observer.observe(el)
        }
      }
      reveal(visible)
    }
    const changes = new MutationObserver(records => {
      const added = new Set<Element>()
      for (const record of records) {
        record.removedNodes.forEach(n=>visit(n,added,false))
        record.addedNodes.forEach(n=>visit(n,added,true))
      }
      if (added.size) enter(added)
    })
    function interact(event: Event) {
      if (!(event.target instanceof Element)) return
      const el = event.target.closest('button,a,input,textarea,select')
      if (!el) return
      if (event.type!=='pointerover') {
        const item = el.closest(targets)
        if (item) { played.add(item); observer.unobserve(item); item.removeAttribute('data-entering'); running.get(item)?.cancel() }
      }
      if (el.matches('.brand')) {
        if (event.type==='pointerover' && ((event as PointerEvent).pointerType!=='mouse' ||
          el.contains((event as PointerEvent).relatedTarget as Node | null))) return
        const logo = el.querySelector('img')
        if (logo) play(logo, [
          { transform:'none' },
          { transform:'translateY(-3px) rotate(-9deg) scale(1.09)',offset:.34 },
          { transform:'rotate(4deg) scale(.98)',offset:.65 },
          { transform:'none' },
        ], 520)
      }
    }
    const reset = () => { if (reduced.matches) running.forEach(a=>a.cancel()) }
    reduced.addEventListener('change', reset)
    const events = ['pointerover','pointerdown','focusin']
    events.forEach(type=>host.addEventListener(type,interact))
    changes.observe(host,{ childList:true,subtree:true })
    const initial = new Set<Element>()
    visit(host,initial,true)
    enter(initial)
    return () => {
      observer.disconnect()
      host.querySelectorAll('[data-entering]').forEach(el=>el.removeAttribute('data-entering'))
      changes.disconnect()
      running.forEach(a=>a.cancel())
      reduced.removeEventListener('change', reset)
      events.forEach(type=>host.removeEventListener(type,interact))
    }
  }, [root])
}
