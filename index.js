/**
 * cobound/prova-action — Prova Reasoning Verifier
 *
 * Zero-dependency GitHub Action. Calls the Prova API, writes a Step Summary,
 * optionally posts a PR comment, and fails the step on INVALID reasoning.
 */

'use strict'

const https = require('https')
const fs = require('fs')

// ---------------------------------------------------------------------------
// GitHub Actions toolkit (implemented without @actions/core to stay zero-dep)
// ---------------------------------------------------------------------------

function getInput(name) {
  const key = `INPUT_${name.toUpperCase().replace(/-/g, '_').replace(/ /g, '_')}`
  return (process.env[key] || '').trim()
}

function setOutput(name, value) {
  const f = process.env.GITHUB_OUTPUT
  if (f) fs.appendFileSync(f, `${name}=${value}\n`)
}

function log(msg) {
  process.stdout.write(msg + '\n')
}

function setFailed(msg) {
  process.stdout.write(`::error::${msg}\n`)
  process.exitCode = 1
}

function writeSummary(content) {
  const f = process.env.GITHUB_STEP_SUMMARY
  if (f) fs.appendFileSync(f, content + '\n')
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function request(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = body ? JSON.stringify(body) : null
    const opts = {
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'cobound/prova-action',
        ...headers,
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }
    const req = https.request(opts, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) })
        } catch {
          reject(new Error(`Non-JSON response (${res.statusCode}): ${data.slice(0, 200)}`))
        }
      })
    })
    req.on('error', reject)
    req.setTimeout(90_000, () => req.destroy(new Error('Prova API timed out after 90s')))
    if (payload) req.write(payload)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// PR comment
// ---------------------------------------------------------------------------

async function postPrComment(token, cert) {
  const repo = process.env.GITHUB_REPOSITORY
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!repo || !eventPath || !token) return

  let prNumber
  try {
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'))
    prNumber = event.pull_request?.number || event.number
  } catch {
    return
  }
  if (!prNumber) return

  const icon = cert.verdict === 'VALID' ? '✅' : '❌'
  const lines = [
    `## ${icon} Prova Reasoning Certificate`,
    '',
    `| | |`,
    `|---|---|`,
    `| **Verdict** | \`${cert.verdict}\` |`,
    `| **Certificate** | [${cert.certificate_id}](${cert.certificate_url}) |`,
    `| **Confidence** | ${cert.confidence_score}/100 |`,
  ]
  if (cert.failure) {
    lines.push(`| **Failure** | \`${cert.failure.type}\` — ${cert.failure.location} |`)
    lines.push(`| **Detail** | ${cert.failure.description} |`)
  }
  lines.push('', `[View full certificate →](${cert.certificate_url})`)

  const body = { body: lines.join('\n') }
  const [owner, repoName] = repo.split('/')
  const url = `https://api.github.com/repos/${owner}/${repoName}/issues/${prNumber}/comments`

  try {
    await request('POST', url, body, {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    })
    log(`Posted certificate summary to PR #${prNumber}`)
  } catch (err) {
    log(`Warning: could not post PR comment — ${err.message}`)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function run() {
  const reasoningChain = getInput('reasoning_chain')
  const apiKey = getInput('api_key')
  const sourceUrl = getInput('source_url')
  const domain = getInput('domain')
  const retain = getInput('retain') !== 'false'
  const failOnInvalid = getInput('fail_on_invalid') !== 'false'
  const postComment = getInput('post_pr_comment') !== 'false'
  const githubToken = getInput('github_token')

  if (!reasoningChain) { setFailed('reasoning_chain is required'); return }
  if (!apiKey) { setFailed('api_key is required'); return }

  const payload = {
    reasoning: reasoningChain,
    retain,
    metadata: {
      source: 'github-actions',
      repository: process.env.GITHUB_REPOSITORY || '',
      run_id: process.env.GITHUB_RUN_ID || '',
      sha: process.env.GITHUB_SHA || '',
      ref: process.env.GITHUB_REF || '',
      ...(domain && { domain }),
      ...(sourceUrl && { source_url: sourceUrl }),
    },
  }

  log('Submitting reasoning chain to Prova...')

  let status, cert
  try {
    ;({ status, data: cert } = await request(
      'POST',
      'https://api.prova.cobound.dev/verify',
      payload,
      { Authorization: `Bearer ${apiKey}` }
    ))
  } catch (err) {
    setFailed(`Prova API unreachable: ${err.message}`)
    return
  }

  if (status !== 200) {
    setFailed(`Prova API error ${status}: ${cert?.message || cert?.error || JSON.stringify(cert)}`)
    return
  }

  // Outputs
  setOutput('certificate_id', cert.certificate_id)
  setOutput('verdict', cert.verdict)
  setOutput('confidence_score', String(cert.confidence_score))
  setOutput('certificate_url', cert.certificate_url)

  // Step summary
  const icon = cert.verdict === 'VALID' ? '✅' : '❌'
  const summaryRows = [
    `## ${icon} Prova Reasoning Certificate`,
    '',
    `| Field | Value |`,
    `|-------|-------|`,
    `| **Verdict** | \`${cert.verdict}\` |`,
    `| **Certificate** | [${cert.certificate_id}](${cert.certificate_url}) |`,
    `| **Confidence** | ${cert.confidence_score}/100 |`,
    `| **Prova** | v${cert.prova_version} |`,
    `| **Validator** | v${cert.validator_version} |`,
  ]
  if (cert.failure) {
    summaryRows.push(`| **Failure type** | \`${cert.failure.type}\` |`)
    summaryRows.push(`| **Location** | ${cert.failure.location} |`)
    summaryRows.push(`| **Description** | ${cert.failure.description} |`)
  }
  summaryRows.push('', `[View full certificate →](${cert.certificate_url})`)
  writeSummary(summaryRows.join('\n'))

  // Console
  if (cert.verdict === 'VALID') {
    log(`\u2705 VALID — ${cert.certificate_id} (confidence: ${cert.confidence_score}/100)`)
    log(`Certificate: ${cert.certificate_url}`)
  } else {
    log(`\u274c INVALID — ${cert.certificate_id}`)
    if (cert.failure) {
      log(`  Failure type: ${cert.failure.type}`)
      log(`  Location:     ${cert.failure.location}`)
      log(`  Description:  ${cert.failure.description}`)
    }
    log(`Certificate: ${cert.certificate_url}`)
  }

  // PR comment
  if (postComment && githubToken) {
    await postPrComment(githubToken, cert)
  }

  // Gate
  if (cert.verdict === 'INVALID' && failOnInvalid) {
    setFailed(
      `Reasoning chain is INVALID: ${cert.failure?.type || 'unknown'} — ${cert.certificate_url}`
    )
  }
}

run().catch((err) => setFailed(`Unexpected error: ${err.message}`))
