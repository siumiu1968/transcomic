import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { hrefFor } from './api'
import type { Route } from './types'

type Selection = {
  hid: string; title: string; url?: string; from: string; top: number; railTop?: number
  shelf: number; rails: number[]; keyboard: boolean
}
type Position = { rect: DOMRect; image: HTMLImageElement }

function position(cover?: Element | null) {
  const image = cover?.querySelector<HTMLImageElement>('img.loaded:not(.thumbnail)') ??
    cover?.querySelector<HTMLImageElement>('img.thumbnail')
  if (!image?.naturalWidth || !cover || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const rect = cover.getBoundingClientRect()
  if (rect.top < 0 || rect.bottom > innerHeight + 40 || rect.left < 0 || rect.right > innerWidth) return
  return { rect, image }
}

// Use a temporary copy outside the clipped carousel. It never handles input,
// and the destination stays in normal flow even if a user navigates again.
function travel(start: Position, end: HTMLElement, root: HTMLElement) {
  end.dataset.travelling = 'true'
  const to = end.getBoundingClientRect()
  if (!to.width || to.top >= innerHeight || to.bottom < 0 || !end.animate ||
      matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const { rect: from, image } = start
  const copy = image.cloneNode(false) as HTMLImageElement
  copy.className = 'travelling-cover'
  copy.setAttribute('aria-hidden', 'true')
  Object.assign(copy.style, {
    left: to.x+'px', top: to.y+'px', width: to.width+'px', height: to.height+'px',
    borderRadius: getComputedStyle(end).borderRadius,
  })
  root.appendChild(copy)
  const effect = copy.animate([
    { transform: 'translate('+(from.x-to.x)+'px,'+(from.y-to.y)+'px) scale('+(from.width/to.width)+','+(from.height/to.height)+')' },
    { transform: 'none' },
  ], { duration: 460, easing:'cubic-bezier(.16,1,.3,1)' })
  const reveal = end.animate([{ opacity: 0 }, { opacity: 0, offset: .72 }, { opacity: 1 }], 460)
  const initialY = scrollY
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const onScroll = () => { if (scrollY !== initialY) finish() }
  const finish = () => {
    effect.onfinish = effect.oncancel = null
    copy.remove()
    reduced.removeEventListener('change', finish)
    effect.cancel()
    reveal.cancel()
    window.removeEventListener('scroll', onScroll)
    window.removeEventListener('resize', finish)
  }
  reduced.addEventListener('change', finish)
  window.addEventListener('scroll', onScroll, {passive:true})
  window.addEventListener('resize', finish)
  effect.onfinish = effect.oncancel = finish
  return finish
}

export function useCardTravel(route: Route) {
  const root = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState<Selection>()
  const pending = useRef<Selection | undefined>(undefined)
  const start = useRef<Position | undefined>(undefined)
  const previous = useRef(route)
  const remember = (event: React.MouseEvent) => {
    const card = (event.target as Element).closest<HTMLButtonElement>('.card')
    if (!card?.dataset.hid || !root.current) return
    const rails = Array.from(root.current.querySelectorAll('.carousel'))
    const shelf = rails.findIndex(rail => rail.contains(card))
    const cover = card.querySelector('.cover')
    const img = cover?.querySelector<HTMLImageElement>('img.loaded')
    start.current = position(cover)
    pending.current = {
      hid: card.dataset.hid, title: card.title, from: hrefFor(route), top: scrollY,
      url: img?.dataset.coverUrl && new URL(img.dataset.coverUrl,location.origin).searchParams.get('url') || card.dataset.poster,
      shelf, railTop: rails[shelf]?.getBoundingClientRect().top, rails: rails.map(rail => rail.scrollLeft),
      keyboard: event.detail === 0,
    }
  }
  const beforeRoute = useCallback((next: Route) => {
    if (pending.current && next.book===pending.current.hid) setSelection(pending.current)
    pending.current = undefined
    if (!next.book && previous.current.book) start.current = position(root.current?.querySelector('.detail > .cover'))
  }, [])
  useLayoutEffect(() => {
    const main = root.current
    const prev = previous.current
    previous.current = route
    const origin = start.current
    start.current = undefined
    if (!main || route.read || !selection) return
    if (route.book === selection.hid && !prev.book) {
      const cover = main.querySelector<HTMLElement>('.detail > .cover')
      if (cover && origin) return travel(origin, cover, main)
    }
    if (prev.book !== selection.hid || hrefFor(route) !== selection.from) return
    const rails = main.querySelectorAll<HTMLElement>('.carousel')
    rails.forEach((rail, i) => { rail.scrollLeft = selection.rails[i] ?? 0 })
    const rail = rails[selection.shelf]
    const scope = rail ?? main
    const card = Array.from(scope.querySelectorAll<HTMLButtonElement>('.card')).find(c=>c.dataset.hid===selection.hid)
    if (!card) return
    card.dataset.returned = 'true'
    if (selection.keyboard) card.focus({ preventScroll:true })
    const cover = card.querySelector<HTMLElement>('.cover')
    if (!rail || selection.railTop === undefined) {
      window.scrollTo({ top: selection.top, behavior:'instant' })
      if (cover && origin) return travel(origin, cover, main)
      return
    }
    // History can restore the old scrollY after popstate. Before the next paint,
    // align the row even if Continue reading arrived while the book was open.
    const railTop = selection.railTop
    let finish: (()=>void) | undefined
    const frame = requestAnimationFrame(() => {
      const delta = rail.getBoundingClientRect().top - railTop
      if (Math.abs(delta) > .5) window.scrollBy({ top: delta, behavior:'instant' })
      if (cover && origin) finish = travel(origin, cover, main)
    })
    return () => { cancelAnimationFrame(frame); finish?.() }
  }, [route, selection])
  return { root, remember, beforeRoute, preview: selection?.hid===route.book ? selection : undefined }
}
