import React from "react";

// A next/link stand-in for `jest.mock("next/link", ...)`: it runs the caller's
// onClick, then keeps the page still where the real Link would navigate. The
// `prefetch` prop is not a DOM attribute; it shows as `data-prefetch`.
function Link({
  href,
  children,
  prefetch,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string;
  prefetch?: boolean;
}) {
  return (
    <a
      href={href}
      data-prefetch={String(prefetch)}
      {...rest}
      onClick={(event) => {
        rest.onClick?.(event);
        event.preventDefault();
      }}
    >
      {children}
    </a>
  );
}

export default Link;
export const useLinkStatus = () => ({ pending: false });
