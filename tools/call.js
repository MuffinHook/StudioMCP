// dev helper: node tools/call.js <tool> '<json args>'  -> runs one tool through the hub (start the hub first)
const http = require('http')
const fs = require('fs')
const [tool, json] = process.argv.slice(2)
const ctxFile = require('os').tmpdir() + '/studiomcp-call-ctx.json'
let ctx = { sticky: null, cursors: {} }
try { ctx = JSON.parse(fs.readFileSync(ctxFile, 'utf8')) } catch {}
ctx.cwd = process.cwd()
ctx.who = 'call.js'
const body = JSON.stringify({ tool, args: JSON.parse(json || '{}'), ctx })
const t0 = Date.now()
const req = http.request({ host: '127.0.0.1', port: 44755, path: '/call', method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
    let d = ''
    res.on('data', c => d += c)
    res.on('end', () => {
        const data = JSON.parse(d)
        if (data.error) return console.log('HUB ERROR', data.error)
        fs.writeFileSync(ctxFile, JSON.stringify(data.ctx))
        for (const c of data.result.content) {
            if (c.type === 'text') console.log(c.text)
            else { const f = require('os').tmpdir() + '/studiomcp-shot.png'; fs.writeFileSync(f, Buffer.from(c.data, 'base64')); console.log('[image saved ' + f + ']') }
        }
        console.log(`-- ${data.result.isError ? 'ERROR ' : ''}${Date.now() - t0}ms`)
    })
})
req.on('error', e => { console.log('CLIENT ERROR', e.message); process.exit(1) })
req.end(body)
