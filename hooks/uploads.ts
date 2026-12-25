import { commandWordIndex, own, withoutProse } from "./blast-radius.js"
import { lastPart, nestedCommands, quotedCommands, readApart, SHELL_HEADS, substitutionBodies, wordPath, type PathEnv, type QWord } from "./logic.js"

// What a Bash command sends to a website with curl or wget (TRDD-E1WZ3KDU, issue 107). Owner, 2026-12-24, of five publishing commands: "only 5 must be blocked", number 5 being a secret sent to a website.
// WHY this module never says what a secret is (golden rule G2.1): it only finds the texts and files that leave the computer; register.tsx shows them to the secrets-shield-core library, which decides.
// WHY logins are left out (a header, a cookie, -u, the user part of an address): that is how a request logs in to a service, and it must pass.
// NOT COVERED: the value of a variable that the command does not set itself, the output of a program other than cat, base64, gzip, echo and printf, a file named by a pattern, a config file of curl, and any other program that sends.
export type Upload = { texts: string[]; files: string[] }

type Kind = "text" | "data" | "encoded" | "form" | "file"
const LONG_KINDS: Record<string, Kind> = {
  "--data": "data", "--data-ascii": "data", "--data-binary": "data", "--json": "data", "--data-raw": "text", "--form-string": "text",
  ["--data-url" + "encode"]: "encoded", "--url-query": "encoded", "--form": "form", "--upload-file": "file",
  "--post-data": "text", "--body-data": "text", "--post-file": "file", "--body-file": "file",
}
const SHORT_KINDS: Record<string, Kind> = { d: "data", F: "form", T: "file" }
const LOGIN_LONG = new Set(["--header", "--proxy-header", "--user", "--proxy-user", "--password", "--http-user", "--http-password", "--ftp-user", "--ftp-password", "--proxy-password", "--oauth2-bearer", "--cookie", "--cert", "--key", "--pass", "--proxy-cert", "--proxy-key", "--proxy-pass"])
const LOGIN_SHORT = "HuUbE"
// The options that can lead a request for this computer somewhere else.
const REROUTE = new Set(["-x", "--proxy", "--pre" + "proxy", "--socks4", "--socks4a", "--socks5", "--socks5-hostname", "--connect-to", "--resolve", "-K", "--config"])
// Other options that take a value. One that is missing here only makes its value count as an address, so more is shown to the library.
const VALUE_LONG = new Set(["--request", "--output", "--output-dir", "--max-time", "--connect-timeout", "--retry", "--retry-delay", "--retry-max-time", "--write-out", "--user-agent", "--referer", "--range", "--cacert", "--capath", "--dump-header", "--cookie-jar", "--limit-rate", "--max-filesize", "--max-re" + "dirs", "--method", "--output-document", "--timeout", "--tries"])
const CURL_VALUE_SHORT = "AbcCdDeEFHKmoPQrtTuUwxXyYz"
const WGET_VALUE_SHORT = "aeiOoPtTUwQ"
const LOCAL_ADDRESS = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|[\w-]+\.localhost)(?::\d+)?(?:[/?#]|$)/i
const SETTING = /^([A-Za-z_]\w*)=(.*)$/s
const SETTERS = new Set(["export", "local", "declare", "typeset", "readonly"])
const FILE_PRINTERS = new Set(["cat", "base64", "gzip"])
const TEXT_PRINTERS = new Set(["echo", "printf"])
// WHY limits: a variable that is set to itself twice doubles with every step, and a text can name it many times.
const VALUE_MAX = 4096
const FILLED_MAX = 200_000

type Found = { texts: Set<string>; files: Set<string> }
type Reading = { base: PathEnv; found: Found; vars: Map<string, string>; docs: () => string[] }

export function uploadOf(command: string, env: PathEnv): Upload | null {
  if (!/\b(?:curl|wget)\b/.test(command)) return null
  const found: Found = { texts: new Set(), files: new Set() }
  let docs: string[] | null = null
  const heredocs = () => {
    if (docs === null) withoutProse(command, (docs = []))
    return docs
  }
  // WHY it always answers null: readApart stops at the first hit, and here every reading adds what it finds.
  readApart(command, (text) => {
    scan(text, { base: env, found, vars: new Map(), docs: heredocs }, 0)
    return null
  })
  return found.texts.size + found.files.size === 0 ? null : { texts: [...found.texts], files: [...found.files] }
}

// The text with the variables that the command itself set to a plain text filled in.
function filled(text: string, vars: Reading["vars"]): string {
  if (vars.size === 0 || !text.includes("$")) return text
  let left = FILLED_MAX
  return text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (written, braced?: string, bare?: string) => {
    const value = vars.get(braced ?? bare ?? "")
    if (value === undefined || value.length > left) return written
    left -= value.length
    return value
  })
}

function scan(raw: string, reading: Reading, depth: number): void {
  if (depth > 3) return
  const { vars } = reading
  const piped: boolean[] = []
  const commands = quotedCommands(raw, [], piped)
  for (const [c, words] of commands.entries()) {
    const texts = words.map((word) => word.text)
    for (const word of words) if (word.sub) for (const body of substitutionBodies(word.text)) scan(body, reading, depth + 1)
    const at = commandWordIndex(texts)
    const head = lastPart(filled(texts[at] ?? "", vars))
    for (const [k, text] of texts.entries()) {
      const setting = k < at || SETTERS.has(head) ? SETTING.exec(text) : null
      if (setting === null) continue
      const value = filled(setting[2]!, vars)
      if (value.length > VALUE_MAX) vars.delete(setting[1]!)
      else vars.set(setting[1]!, value)
    }
    const rest = words.slice(at + 1)
    if (SHELL_HEADS.has(head)) for (let k = 0; k + 1 < rest.length; k++) if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[k]!.text)) scan(rest[k + 1]!.text, reading, depth + 1)
    if (head === "eval") scan(rest.map((word) => word.text).join(" "), reading, depth + 1)
    if (head === "curl" || head === "wget") readSender(head, rest, reading, piped[c] ? commands[c - 1] : undefined, commands[c + 1])
  }
  for (const body of nestedCommands(raw)) scan(body, reading, depth + 1)
}

// before: the command whose output is piped into this one. after: the next command, which the reader cuts off an unquoted $( ).
function readSender(head: "curl" | "wget", words: QWord[], reading: Reading, before: QWord[] | undefined, after: QWord[] | undefined): void {
  const texts: string[] = []
  const files: string[] = []
  const addresses: string[] = []
  const inputs: { text: string; isFile: boolean }[] = []
  let takesInput = false
  let isRerouted = false
  const place = reading.base
  const addFile = (text: string) => {
    if (text === "-") takesInput = true
    else {
      const path = wordPath(text, /^~(\/|$)/.test(text), text.startsWith("$"), place, place.home)
      if (path !== null && !path.includes("$")) files.push(path)
    }
  }
  const addPrinted = (printer: QWord[] | undefined) => {
    const printed = printer?.map((word) => filled(word.text, reading.vars)) ?? []
    const at = commandWordIndex(printed)
    const name = lastPart(printed[at] ?? "")
    const operands = printed.slice(at + 1).filter((text) => !text.startsWith("-"))
    if (FILE_PRINTERS.has(name)) for (const text of operands) addFile(text)
    if (TEXT_PRINTERS.has(name)) texts.push(operands.join(" "))
  }
  const send = (kind: Kind, word: QWord | undefined, written: string) => {
    if (written === "" && word === undefined) return
    const text = filled(written, reading.vars)
    if (kind !== "file") texts.push(text)
    if (word?.sub) for (const body of substitutionBodies(written)) addPrinted(quotedCommands(body)[0])
    if (written.endsWith("$") && word === words[words.length - 1]) addPrinted(after)
    if (kind === "file") addFile(text === "." ? "-" : text)
    if (kind === "data" && text.startsWith("@")) addFile(text.slice(1))
    if (kind === "encoded") {
      const file = /^[^=@]*@(.+)$/s.exec(text)
      if (file !== null) addFile(file[1]!)
    }
    if (kind === "form") {
      const file = /^[^=]*=[@<]([^;]+)/s.exec(text)
      if (file !== null) for (const part of file[1]!.split(",")) addFile(part.replace(/^"|"$/g, ""))
    }
  }
  const valueShort = head === "curl" ? CURL_VALUE_SHORT : WGET_VALUE_SHORT
  for (let k = 0; k < words.length; k++) {
    const word = words[k]!
    const text = word.text
    if (word.redir !== -1) {
      const redirect = /^(<<<|<<|<|>[>|]?)(.*)$/s.exec(text.slice(word.redir))
      if (redirect === null) continue
      const target = redirect[2] !== "" ? redirect[2]! : (words[++k]?.text ?? "")
      if (redirect[1] === "<") inputs.push({ text: target, isFile: true })
      if (redirect[1] === "<<<") inputs.push({ text: target, isFile: false })
      if (redirect[1] === "<<") for (const body of reading.docs()) inputs.push({ text: body, isFile: false })
      continue
    }
    if (text.startsWith("--")) {
      const cut = text.indexOf("=")
      const name = cut === -1 ? text : text.slice(0, cut)
      const kind = own(LONG_KINDS, name)
      if (REROUTE.has(name)) isRerouted = true
      const takesValue = kind !== undefined || name === "--url" || LOGIN_LONG.has(name) || VALUE_LONG.has(name) || REROUTE.has(name)
      const holder = takesValue && cut === -1 ? words[++k] : word
      const value = cut === -1 ? (holder?.text ?? "") : text.slice(cut + 1)
      if (kind !== undefined) send(kind, holder, value)
      else if (name === "--url") addresses.push(filled(value, reading.vars))
      continue
    }
    if (text.startsWith("-") && text.length > 1) {
      if (REROUTE.has(text.slice(0, 2))) isRerouted = true
      // A short option can stand in a cluster, and its value is the rest of the word or the next word.
      const letter = [...text].findIndex((ch, i) => i > 0 && valueShort.includes(ch))
      if (letter === -1) continue
      const name = text[letter]!
      const holder = letter + 1 < text.length ? word : words[++k]
      const value = holder === word ? text.slice(letter + 1) : (holder?.text ?? "")
      const kind = head === "curl" ? own(SHORT_KINDS, name) : undefined
      if (kind !== undefined) send(kind, holder, value)
      else if (head === "curl" && LOGIN_SHORT.includes(name)) continue
      continue
    }
    addresses.push(filled(text, reading.vars))
  }
  if (takesInput) {
    addPrinted(before)
    for (const input of inputs) if (input.isFile) addFile(filled(input.text, reading.vars))
    else texts.push(filled(input.text, reading.vars))
  }
  // A request to this computer sends nothing to a website.
  if (!isRerouted && addresses.length > 0 && addresses.every((address) => LOCAL_ADDRESS.test(address))) return
  for (const text of texts) if (text !== "") reading.found.texts.add(text)
  for (const address of addresses) reading.found.texts.add(address.replace(/:\/\/[^/@\s?#]*@/, "://"))
  for (const file of files) reading.found.files.add(file)
}
