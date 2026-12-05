import React from "react";

// A next/link stand-in for `jest.mock("next/link", ...)`: it runs the caller's
// onClick, then keeps the page still where the real Link would navigate.
function Link({
  href,
  children,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href}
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
