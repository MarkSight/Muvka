import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { ConnectionEndpointFields } from "./ConnectionEndpointFields";

// 回归来源：docs/fixlog/2026-10-07-文本连接API格式.md。

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const textEndpoints = {
  submitPath: "",
  pollPath: "",
  authHeader: "Authorization",
  authPrefix: "Bearer ",
};

function renderTextFields(onChange: (endpoints: typeof textEndpoints) => void) {
  render(
    <I18nProvider>
      <ConnectionEndpointFields
        transport="openai_compatible"
        endpoints={textEndpoints}
        onChange={onChange}
        baseUrl="https://ark.cn-beijing.volces.com/api/plan/v3"
        kind="text"
      />
    </I18nProvider>,
  );
  // 文本连接里只有这一个下拉，按角色取，避免把语言写死在查询里。
  return screen.getByRole("combobox");
}

describe("文本连接的「API 格式」下拉", () => {
  it("列出三种格式，只有没有适配器的 Responses 不可选", () => {
    const select = renderTextFields(() => {});
    expect(select).toHaveValue("chat_completions");
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((option) => option.value)).toEqual([
      "chat_completions",
      "responses",
      "anthropic_messages",
    ]);
    expect(options.map((option) => option.disabled)).toEqual([false, true, false]);
    expect(screen.getByText(DICTIONARIES.en.connectionsApiFormatHint)).toBeVisible();
  });

  it("选中 Anthropic Messages 时写出 x-api-key 与空前缀，认证头/前缀收在高级里", () => {
    const onChange = vi.fn();
    const select = renderTextFields(onChange);
    // 原始字段不再直接摆在外面，默认折叠在「高级」里，仍可手动覆盖。
    const advanced = screen.getByText(DICTIONARIES.en.connectionsAdvanced).closest("details");
    expect(advanced).toBeInstanceOf(HTMLDetailsElement);
    expect((advanced as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByLabelText(DICTIONARIES.en.connectionsAuthHeader)).toHaveValue(
      "Authorization",
    );
    fireEvent.change(select, { target: { value: "anthropic_messages" } });
    expect(onChange).toHaveBeenCalledWith({
      ...textEndpoints,
      authHeader: "x-api-key",
      authPrefix: "",
    });
  });

  it("已声明 x-api-key 的连接回显 Anthropic Messages", () => {
    render(
      <I18nProvider>
        <ConnectionEndpointFields
          transport="anthropic"
          endpoints={{ ...textEndpoints, authHeader: "x-api-key", authPrefix: "" }}
          onChange={() => {}}
          baseUrl="https://api.anthropic.com/v1"
          kind="text"
        />
      </I18nProvider>,
    );
    expect(screen.getByLabelText(DICTIONARIES.en.connectionsApiFormat)).toHaveValue(
      "anthropic_messages",
    );
  });

  it.each(["zh", "en", "ja"] as const)("%s 三语都渲染格式标签与说明", (locale) => {
    localStorage.setItem("mal_locale", locale);
    const t = DICTIONARIES[locale];
    renderTextFields(() => {});
    const select = screen.getByLabelText(t.connectionsApiFormat);
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((option) => option.textContent)).toEqual([
      t.connectionsApiFormat_chat_completions,
      t.connectionsApiFormat_responses,
      t.connectionsApiFormat_anthropic_messages,
    ]);
    expect(screen.getByText(t.connectionsApiFormatHint)).toBeVisible();
  });

  it("媒体连接不受影响：仍直接给出路径与认证字段", () => {
    render(
      <I18nProvider>
        <ConnectionEndpointFields
          transport="generic_async_job"
          endpoints={{
            submitPath: "/videos/generations",
            pollPath: "/videos/tasks/{id}",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          }}
          onChange={() => {}}
          baseUrl="https://example.test/v1"
          kind="video"
        />
      </I18nProvider>,
    );
    expect(screen.queryByLabelText(DICTIONARIES.en.connectionsApiFormat)).toBeNull();
    expect(screen.getByLabelText(DICTIONARIES.en.connectionsAuthHeader)).toHaveValue(
      "Authorization",
    );
  });

  it("识别连接直接给出提交路径与认证字段，没有轮询路径", () => {
    render(
      <I18nProvider>
        <ConnectionEndpointFields
          transport="generic_transcription"
          endpoints={{
            submitPath: "/audio/transcriptions",
            pollPath: "",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          }}
          onChange={() => {}}
          baseUrl="https://asr.example.test/v1"
          kind="transcription"
        />
      </I18nProvider>,
    );
    expect(screen.getByLabelText(DICTIONARIES.en.connectionsSubmitPath)).toHaveValue(
      "/audio/transcriptions",
    );
    expect(screen.queryByLabelText(DICTIONARIES.en.connectionsPollPath)).toBeNull();
  });
});
