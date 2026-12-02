// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import LoginPage from "./page";

it("keeps credential submission disabled until the login handler is ready", () => {
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(createElement(LoginPage));
  const form = root.querySelector("form");
  expect(form?.method).toBe("post");
  expect(form?.querySelector("fieldset")?.disabled).toBe(true);
  expect(form?.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
});
