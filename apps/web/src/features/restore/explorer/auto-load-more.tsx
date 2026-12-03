import * as React from "react";

import { Button } from "@/components/ui/button";

/**
 * The end of a paged list: loads the next page as soon as it scrolls into view, and stays a
 * button for keyboards and for browsers without IntersectionObserver.
 */
export function AutoLoadMore({
  loading,
  onMore,
  label,
}: {
  loading: boolean;
  onMore: () => void;
  label: string;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const more = React.useRef(onMore);
  more.current = onMore;
  const busy = React.useRef(loading);
  busy.current = loading;
  React.useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!busy.current && entries.some((entry) => entry.isIntersecting)) {
          more.current();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} data-slot="auto-load-more">
      <Button variant="outline" size="sm" className="w-full" onClick={onMore} loading={loading}>
        {label}
      </Button>
    </div>
  );
}
