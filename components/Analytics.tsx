'use client'

import { useEffect, useState } from 'react'
import Script from 'next/script'
import { usePathname } from 'next/navigation'

const GA_ID = 'G-M6KH8CNG8Q'

// Pages where a visit by itself reveals something about a person's care, or
// where patient records are on screen. Google Analytics must never run there.
const PRIVATE_PREFIXES = ['/intake', '/dashboard']

function isPrivatePath(pathname: string): boolean {
  return PRIVATE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

export function Analytics() {
  const pathname = usePathname() || ''
  const isPrivate = isPrivatePath(pathname)
  const [loaded, setLoaded] = useState(false)

  // Google's own off switch. Set while rendering, so it is already in place
  // before the browser's address changes and Analytics could record the page.
  if (typeof window !== 'undefined') {
    ;(window as unknown as Record<string, boolean>)[`ga-disable-${GA_ID}`] = isPrivate
  }

  // The script is only ever added from a public page. Someone who lands
  // straight on the intake form or the dashboard never downloads it.
  useEffect(() => {
    if (!isPrivate) setLoaded(true)
  }, [isPrivate])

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
          gtag('config', '${GA_ID}');
        `}
      </Script>
    </>
  )
}
