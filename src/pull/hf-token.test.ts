import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { _resetTokenCache, hfHeaders, readHfToken } from "./hf-token.js"

describe("readHfToken and hfHeaders", () => {
  const origHfToken = process.env.HF_TOKEN
  const origHubToken = process.env.HUGGING_FACE_HUB_TOKEN
  const origHfHome = process.env.HF_HOME
  const origHfTokenPath = process.env.HF_TOKEN_PATH
  let tmpHfHome: string
  let tokenFile: string

  beforeEach(() => {
    _resetTokenCache()
    delete process.env.HF_TOKEN
    delete process.env.HUGGING_FACE_HUB_TOKEN
    delete process.env.HF_TOKEN_PATH
    tmpHfHome = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-hf-token-test-"))
    process.env.HF_HOME = tmpHfHome
    tokenFile = path.join(tmpHfHome, "token")
  })

  afterEach(() => {
    _resetTokenCache()
    if (origHfToken !== undefined) process.env.HF_TOKEN = origHfToken
    else delete process.env.HF_TOKEN

    if (origHubToken !== undefined) process.env.HUGGING_FACE_HUB_TOKEN = origHubToken
    else delete process.env.HUGGING_FACE_HUB_TOKEN

    if (origHfHome !== undefined) process.env.HF_HOME = origHfHome
    else delete process.env.HF_HOME

    if (origHfTokenPath !== undefined) process.env.HF_TOKEN_PATH = origHfTokenPath
    else delete process.env.HF_TOKEN_PATH

    fs.rmSync(tmpHfHome, { recursive: true, force: true })
  })

  it("resolves token from HF_TOKEN env var", () => {
    process.env.HF_TOKEN = "  hf_env_token_123  "
    expect(readHfToken()).toBe("hf_env_token_123")
    expect(hfHeaders()).toEqual({
      Accept: "application/json",
      Authorization: "Bearer hf_env_token_123"
    })
    // Test cache hit
    delete process.env.HF_TOKEN
    expect(readHfToken()).toBe("hf_env_token_123")
  })

  it("resolves token from legacy HUGGING_FACE_HUB_TOKEN env var", () => {
    process.env.HUGGING_FACE_HUB_TOKEN = "hf_legacy_token_456"
    expect(readHfToken()).toBe("hf_legacy_token_456")
  })

  it("returns undefined if env token is empty string or whitespace", () => {
    process.env.HF_TOKEN = "   "
    expect(readHfToken()).toBeUndefined()
  })

  it("falls back to HUGGING_FACE_HUB_TOKEN and token file when HF_TOKEN is whitespace-only", () => {
    process.env.HF_TOKEN = "   "
    process.env.HUGGING_FACE_HUB_TOKEN = "  hf_fallback_hub  "
    expect(readHfToken()).toBe("hf_fallback_hub")

    _resetTokenCache()
    process.env.HUGGING_FACE_HUB_TOKEN = "  "
    fs.writeFileSync(tokenFile, "hf_fallback_file\n", "utf8")
    expect(readHfToken()).toBe("hf_fallback_file")
  })

  it("reads token from HF_HOME/token when env vars are missing", () => {
    fs.writeFileSync(tokenFile, "  hf_file_token_789  \n", "utf8")

    expect(readHfToken()).toBe("hf_file_token_789")
  })

  it("prefers HF_TOKEN_PATH over HF_HOME/token", () => {
    const customTokenFile = path.join(tmpHfHome, "custom-token")
    fs.writeFileSync(tokenFile, "hf_home_token\n", "utf8")
    fs.writeFileSync(customTokenFile, "hf_custom_token\n", "utf8")
    process.env.HF_TOKEN_PATH = customTokenFile

    expect(readHfToken()).toBe("hf_custom_token")
  })

  it("returns undefined when token file is empty or whitespace", () => {
    fs.writeFileSync(tokenFile, "   \n", "utf8")

    expect(readHfToken()).toBeUndefined()
    expect(hfHeaders()).toEqual({ Accept: "application/json" })
  })

  it("returns undefined when token file does not exist", () => {
    expect(readHfToken()).toBeUndefined()
    expect(hfHeaders()).toEqual({ Accept: "application/json" })
  })
})
