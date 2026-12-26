import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import PageError from "../app/error";

const props = (reset: () => void) => ({
  reset,
  error: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
    digest: "123456",
  }),
});

it("says what to do and shows nothing of the error", () => {
  const html = renderToStaticMarkup(createElement(PageError, props(vi.fn())));
  expect(html).toContain("FounderOS could not load this page");
  expect(html).toContain("pnpm local:doctor");
  expect(html).toContain("Try again");
  for (const internal of ["ECONNREFUSED", "5432", "123456"])
    expect(html).not.toContain(internal);
});

it("tries the page again", () => {
  const reset = vi.fn();
  const find = (node: ReactNode): (() => void) | undefined => {
    if (!isValidElement<{ onClick?: () => void; children?: ReactNode }>(node))
      return Array.isArray(node) ? node.map(find).find(Boolean) : undefined;
    return node.props.onClick ?? find(node.props.children);
  };
  find(PageError(props(reset)))?.();
  expect(reset).toHaveBeenCalledOnce();
});
