'use client'

import { useEffect, useState } from 'react'
import Script from 'next/script'
import { usePathname } from 'next/navigation'

const GA_ID = 'G-M6KH8CNG8Q'

// Pages where a visit by itself reveals something about a person's care, or
// where patient records are on screen. Google Analytics must never run there,
// and must never be told that a visitor came from there.
const PRIVATE_PREFIXES = ['/intake', '/dashboard']

function isPrivatePath(pathname: string): boolean {
  return PRIVATE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

export function Analytics() {
  const pathname = usePathname() || ''
  const isPrivate = isPrivatePath(pathname)
  // True once the Analytics script has been added to this page load.
  const [loaded, setLoaded] = useState(false)

  // Google's own off switch, set while rendering so it is in place before the
  // browser's address changes.
  if (typeof window !== 'undefined') {
    ;(window as unknown as Record<string, boolean>)[`ga-disable-${GA_ID}`] = isPrivate
  }

  // The script is only ever added from a public page. Someone who lands
  // straight on the intake form or the dashboard never downloads it.
  useEffect(() => {
    if (!isPrivate) setLoaded(true)
  }, [isPrivate])

  // Once the script is on the page it remembers the last address it saw and
  // reports it as the "previous page" on the next page view. So a private page
  // must always be its own fresh page load, with no Analytics in it at all.
  //
  // 1. Links from a public page into a private one load the page normally
  //    instead of switching in place.
  useEffect(() => {
    if (!loaded) return
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!link || link.target === '_blank' || link.origin !== window.location.origin) return
      if (!isPrivatePath(link.pathname)) return
      event.preventDefault()
      event.stopPropagation()
      window.location.assign(link.href)
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [loaded])

  // 2. Safety net for any other way in (back button, a redirect in code): if a
  //    private page is showing while the script is present, reload it clean.
  useEffect(() => {
    if (isPrivate && loaded) window.location.reload()
  }, [isPrivate, loaded])

  if (!loaded) return null

  return (
    <>
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
        strategy="afterInteractive"
      />
      <Script id="google-analytics" strategy="afterInteractive">
        {`
          window.dataLayer = window.dataLayer || [];
          function gtag(){dataLayer.push(arguments);}
          gtag('js', new Date());
          (function () {
            var referrer = document.referrer || '';
            try {
              var from = referrer ? new URL(referrer) : null;
              if (from && from.origin === window.location.origin && /^\\/(intake|dashboard)(\\/|$)/.test(from.pathname)) {
                referrer = window.location.origin + '/';
              }
            } catch (e) {
              referrer = '';
            }
            gtag('config', '${GA_ID}', referrer ? { page_referrer: referrer } : {});
          })();
        `}
      </Script>
    </>
  )
}
