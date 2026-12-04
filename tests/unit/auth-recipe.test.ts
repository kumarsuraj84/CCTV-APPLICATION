// DW-2 (brief items 2 and 3): the Supabase Auth Windows build recipe and the Caddy import file, checked by READING them only. Nothing
// here builds, runs Go or Caddy, or writes a file (the owner's antivirus: deploy/windows/auth/build-auth.ps1 runs on a build computer,
// never in the default tests; tests/unit/windows-scripts.test.ts parses it).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')
const AUTH = path.join(ROOT, 'deploy', 'windows', 'auth')
const read = (...p: string[]) => readFileSync(path.join(ROOT, ...p), 'utf8')
const SOURCE_SHA = '359a3235b3280e8c8c175559450a07b72249504edc55b266ab9be1776470526b'
const PROOF_EXE_SHA = '0d935fc253bba954b72a015ddffb0b7f623996ace9e1221a8f678916498f5d2d'

describe('Supabase Auth for Windows: the recipe (DW-2)', () => {
  const patch = readFileSync(path.join(AUTH, 'auth-v2.197.0-windows-reuseport.patch'), 'utf8')

  it('the patch: LF only; serve_cmd.go loses the unix import and calls setReusePort; two build-tagged files keep Unix as upstream', () => {
    expect(patch).not.toContain('\r')
    expect(read('deploy', 'windows', 'auth', '.gitattributes')).toMatch(/^\*\.patch text eol=lf$/m)
    const files = [...patch.matchAll(/^diff --git a\/(\S+) b\/\1$/gm)].map((m) => m[1]).sort()
    expect(files).toEqual(['cmd/reuseport_unix.go', 'cmd/reuseport_windows.go', 'cmd/serve_cmd.go'])
    const serve = patch.slice(patch.indexOf('diff --git a/cmd/serve_cmd.go'))
    const removed = serve.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'))
    const added = serve.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    expect(removed).toEqual(['-\t"golang.org/x/sys/unix"', '-', '-\t\t\t\tserr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1) // #nosec G115'])
    expect(added).toEqual(['+\t\t\t\tserr = setReusePort(fd)'])
    const unix = patch.slice(patch.indexOf('diff --git a/cmd/reuseport_unix.go'), patch.indexOf('diff --git a/cmd/reuseport_windows.go'))
    expect(unix).toContain('+//go:build !windows')
    expect(unix).toContain('+\treturn unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1) // #nosec G115')
    const win = patch.slice(patch.indexOf('diff --git a/cmd/reuseport_windows.go'), patch.indexOf('diff --git a/cmd/serve_cmd.go'))
    expect(win).toContain('+//go:build windows')
    expect(win).toContain('+func setReusePort(fd uintptr) error { return nil }')
    expect(win).not.toMatch(/unix|syscall/)
  })

  it('README and build script name the same pinned inputs: source v2.197.0 and its SHA-256, Go 1.27.4, the build command, the proof output', () => {
    const readme = read('deploy', 'windows', 'auth', 'README.md')
    const build = read('deploy', 'windows', 'auth', 'build-auth.ps1')
    expect(readme).toContain('v2.197.0')
    expect(readme).toContain(SOURCE_SHA)
    expect(build).toContain(`$SourceSha256 = '${SOURCE_SHA}'`)
    expect(readme).toContain('go1.27.4')
    expect(build).toContain("$GoVersion = 'go1.27.4 windows/amd64'")
    expect(readme).toContain('178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e')
    for (const t of [readme, build]) {
      expect(t).toMatch(/go build -trimpath -ldflags "-X github\.com\/supabase\/auth\/internal\/utilities\.Version=(2\.197\.0-win-proof|\$Version)" -o (auth\.exe|\$out) \./)
      expect(t).toMatch(/GOTOOLCHAIN/)
      expect(t).toMatch(/CGO_ENABLED/)
      expect(t).toMatch(/go mod verify|mod verify/)
    }
    expect(build).toContain("[string]$Version = '2.197.0-win-proof'")
    expect(readme).toContain(PROOF_EXE_SHA)
    expect(readme).toContain('53875712')
    // Honest about reproducibility: not proven here.
    expect(readme).toMatch(/Reproducible: not proven/)
    // The CityKart configuration pins the same program until a CityKart build is approved.
    expect(read('deploy', 'windows', 'drishti.config.citykart.example.psd1')).toContain(`@{ File = 'auth\\auth.exe'; Sha256 = '${PROOF_EXE_SHA}' }`)
    // The script checks before it builds, and starts from a new folder.
    expect(build.indexOf('Get-FileHash -LiteralPath $SourceZip')).toBeLessThan(build.indexOf('Expand-Archive'))
    expect(build.indexOf('apply --check')).toBeLessThan(build.indexOf('& $go build'))
    expect(build).toMatch(/exists already: use a new -WorkDir/)
  })
})

describe('Caddy import file (DW-2)', () => {
  const caddy = read('deploy', 'windows', 'caddy', 'drishti.caddy')
  const code = caddy.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n')
  const block = (start: string) => {
    const i = code.indexOf(start)
    let depth = 0
    for (let j = code.indexOf('{', i); j < code.length; j++) {
      if (code[j] === '{') depth++
      if (code[j] === '}' && --depth === 0) return code.slice(i, j + 1)
    }
    return ''
  }

  it('site blocks only (no global options for the existing Caddy); the public site refuses /auth/v1 and /rest/v1', () => {
    expect(code.trimStart().startsWith('{')).toBe(false)
    expect(code).not.toMatch(/^\s*(admin|auto_https)\b/m)
    const site = block('\ndrishti.citykart.example {')
    expect(site).toMatch(/handle \/auth\/v1\/\* \{\s*respond 404\s*\}/)
    expect(site).toMatch(/handle \/rest\/v1\/\* \{\s*respond 404\s*\}/)
    expect(site).toMatch(/handle \/g\/\* \{\s*reverse_proxy 127\.0\.0\.1:3412/)
    expect(site).toMatch(/handle \{\s*reverse_proxy 127\.0\.0\.1:3212\s*\}/)
    expect(site).not.toMatch(/3220|3221|3222/)
  })

  it('the API site stands in for Kong on loopback only: /auth/v1 -> Auth, /rest/v1 -> PostgREST, prefix removed, nothing else', () => {
    const api = block('http://127.0.0.1:3220 {')
    expect(api).toMatch(/bind 127\.0\.0\.1/)
    expect(api).toMatch(/handle_path \/auth\/v1\/\* \{\s*reverse_proxy 127\.0\.0\.1:3222\s*\}/)
    expect(api).toMatch(/handle_path \/rest\/v1\/\* \{\s*reverse_proxy 127\.0\.0\.1:3221\s*\}/)
    expect(api).toMatch(/handle \{\s*respond 404\s*\}/)
    // The decision on apikey is written down, and no key is in the file.
    expect(caddy).toMatch(/does NOT check apikey, deliberately/)
    expect(code).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/)
    // The same ports as the generated env files (scripts/lib/prod-env.mjs DATA_SERVICE_PORTS).
    expect(read('scripts', 'lib', 'prod-env.mjs')).toContain('DATA_SERVICE_PORTS = { api: 3220, rest: 3221, auth: 3222 }')
  })
})
