import * as fs from "fs"
import * as os from "os"
import * as path from "path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "athanor-test-"))
process.env.ATHANOR_HOME = path.join(root, "athanor")
process.env.PI_HOME = path.join(root, "pi")
process.env.HF_HOME = path.join(root, "hf")
delete process.env.HF_TOKEN_PATH
fs.mkdirSync(process.env.ATHANOR_HOME, { recursive: true })
fs.mkdirSync(process.env.PI_HOME, { recursive: true })
fs.mkdirSync(process.env.HF_HOME, { recursive: true })

process.on("exit", () => {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // ignore cleanup failures
  }
})
