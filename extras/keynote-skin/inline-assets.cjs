// Inline the official artwork into client.js as base64 data URIs.
const fs = require('node:fs')
const path = require('node:path')

const dir = 'E:\\dsh-数据\\skin-preview'
const file = path.join(dir, 'plugin', 'keynote-skin', 'client.js')
const mark = fs.readFileSync(path.join(dir, 'deepseek-mark.png')).toString('base64')
const logo = fs.readFileSync(path.join(dir, 'deepseek-logo.png')).toString('base64')

let source = fs.readFileSync(file, 'utf8')
source = source.replace('__MARK_BASE64__', mark).replace('__LOGO_BASE64__', logo)
fs.writeFileSync(file, source, 'utf8')
console.log('mark', mark.length, 'logo', logo.length, 'remaining placeholders',
  source.includes('__MARK_BASE64__') || source.includes('__LOGO_BASE64__'))
