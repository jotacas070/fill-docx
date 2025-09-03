import express from 'express'
import { createClient } from '@supabase/supabase-js'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import PizZip from 'pizzip'
import Docxtemplater from 'docxtemplater'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const app = express()
app.use(express.json({ limit: '2mb' }))

// ENV obligatorios
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BUCKET_NAME, TEMPLATE_DIR, PORT } = process.env
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY')
  process.exit(1)
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
const BUCKET = BUCKET_NAME || 'docs-generados'
const TPL_DIR = TEMPLATE_DIR || path.join(__dirname, 'templates')

app.get('/health', (_, res) => res.json({ ok: true }))

// POST /fill-docx { docType, data:{} }
app.post('/fill-docx', async (req, res) => {
  try {
    const { docType, data } = req.body || {}
    if (!docType || !data) return res.status(400).json({ error: 'docType y data son requeridos' })

    // 1) Busca la plantilla en el catálogo
    const { data: tpl, error: e1 } = await supabase
      .from('template_registry')
      .select('template_name, fields')
      .eq('doc_type', docType)
      .single()
    if (e1) return res.status(400).json({ error: 'docType no encontrado en template_registry' })

    const tplPath = path.join(TPL_DIR, tpl.template_name)
    if (!fs.existsSync(tplPath)) return res.status(404).json({ error: 'Plantilla DOCX no encontrada en templates/' })

    // 2) Valida mínimos requeridos
    const required = (tpl.fields || []).filter(f => f.required).map(f => f.name)
    const faltantes = required.filter(k => data[k] === undefined || data[k] === null || data[k] === '')
    if (faltantes.length) return res.status(422).json({ error: 'Faltan campos requeridos', faltantes })

    // 3) Render DOCX
    const content = fs.readFileSync(tplPath, 'binary')
    const zip = new PizZip(content)
    const doc = new Docxtemplater(zip, { paragraphLoop: true, linebreaks: true })
    doc.setData(data)
    doc.render()
    const buf = doc.getZip().generate({ type: 'nodebuffer' })

    // 4) Sube a Storage
    const filename = `${docType}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.docx`
    const up = await supabase.storage.from(BUCKET).upload(filename, buf, {
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      upsert: true
    })
    if (up.error) return res.status(500).json({ error: up.error.message })

    // 5) URL firmada (1h) + bitácora
    const signed = await supabase.storage.from(BUCKET).createSignedUrl(filename, 3600)
    if (signed.error) return res.status(500).json({ error: signed.error.message })

    await supabase.from('generated_docs').insert({
      doc_type: docType,
      filename,
      url: signed.data.signedUrl,
      payload: data
    })

    return res.json({ url: signed.data.signedUrl, filename })
  } catch (e) {
    return res.status(500).json({ error: e.message })
  }
})

app.listen(PORT || 3000, () => {
  console.log('fill-docx listening on', PORT || 3000)
})