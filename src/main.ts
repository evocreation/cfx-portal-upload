import * as core from '@actions/core'
import puppeteer from 'puppeteer'
import type { Browser, Page } from 'puppeteer'
import axios from 'axios'

import { statSync } from 'fs'
import { open } from 'fs/promises'
import { basename } from 'path'
import {
  BeginUploadResponse,
  ReUploadResponse,
  SSOResponseBody,
  UploadedPart
} from './types.js'
import {
  deleteIfExists,
  resolveAssetId,
  getEnv,
  getUrl,
  preparePuppeteer,
  zipAsset,
  isBetaAsset,
  getFxManifestVersion,
  getChangelog,
  getAssetVersions,
  deleteAssetVersion
} from './utils.js'

/**
 * The main function for the action.
 * @returns {Promise<void>} Resolves when the action is complete.
 */
export async function run(): Promise<void> {
  let browser: Browser | undefined

  try {
    const executablePath = await preparePuppeteer()

    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    })

    const page = await browser.newPage()

    let assetId = core.getInput('assetId')
    let assetName = core.getInput('assetName')

    let zipPath = core.getInput('zipPath')
    const makeZip = core.getInput('makeZip').toLowerCase() === 'true'
    const skipUpload = core.getInput('skipUpload').toLowerCase() === 'true'
    const deleteOlderVersions =
      core.getInput('deleteOlderVersions').toLowerCase() === 'true'
    const useShaVersion =
      core.getInput('useShaVersion').toLowerCase() === 'true'

    const chunkSize = parseInt(core.getInput('chunkSize'))
    const maxRetries = parseInt(core.getInput('maxRetries'))

    if (isNaN(chunkSize)) {
      throw new Error('Invalid chunk size. Must be a number.')
    }

    if (isNaN(maxRetries)) {
      throw new Error('Invalid max retries. Must be a number.')
    }

    if (skipUpload) {
      await loginToPortal(browser, page, maxRetries)
      core.info('Skipping upload...')
      return
    }

    const betaInput = core.getInput('beta').toLowerCase()
    let beta = false

    if (betaInput === 'true') {
      beta = true
    } else if (betaInput === 'false') {
      beta = false
    } else {
      beta = await isBetaAsset(zipPath)
    }

    const changelog = await getChangelog(zipPath)

    // No asset id or name provided, using the repository name
    if (!assetId && !assetName) {
      core.debug('No asset id or name provided, using repository name...')
      assetName = basename(getEnv('GITHUB_WORKSPACE'))
    }

    const version = useShaVersion
      ? getEnv('GITHUB_SHA').slice(0, 7)
      : await getFxManifestVersion(zipPath)

    await loginToPortal(browser, page, maxRetries)

    core.info('Redirected to CFX Portal. Uploading file ...')
    const cookies = await getCookies(browser)

    if (assetName) {
      assetId = await resolveAssetId(assetName, cookies)
    }

    zipPath = await getZipPath(assetName, zipPath, makeZip)
    const uploadedVersionId = await uploadZip(
      zipPath,
      assetId,
      chunkSize,
      cookies,
      beta,
      version,
      changelog
    )

    if (deleteOlderVersions) {
      core.info('Deleting older versions ...')
      const versions = await getAssetVersions(assetId, cookies)
      if (!versions.some(version => version.id === uploadedVersionId)) {
        throw new Error(
          `Uploaded version ${uploadedVersionId} was not found in the asset version list; refusing to delete versions.`
        )
      }

      for (const v of versions) {
        if (v.id !== uploadedVersionId) {
          try {
            await deleteAssetVersion(assetId, v.id, cookies)
          } catch (error) {
            if (
              axios.isAxiosError<{ error?: string }>(error) &&
              error.response?.status === 409 &&
              error.response.data?.error === 'cannot delete last version'
            ) {
              core.warning(
                `CFX Portal refused to delete version ${v.id} because it is the last version. Stopping version cleanup.`
              )
              break
            }

            throw error
          }
        }
      }
    }
  } catch (error) {
    if (axios.isAxiosError(error)) {
      type ErrorData = {
        message?: string
        errors?: string
      }

      const status = error.response?.status
      const data = error.response?.data as ErrorData | undefined
      const message = error.message

      core.error(`API Request failed [${status}]: ${message}`)
      if (data) {
        core.error(`Response body: ${JSON.stringify(data, null, 2)}`)
      }

      core.setFailed(
        data?.message || data?.errors || message || 'Unknown error'
      )
    } else if (error instanceof Error) {
      core.setFailed(error.message)
    }
  } finally {
    await browser?.close()
  }
}

/**
 * Logs in to the CFX Portal and waits for the page to load.
 * If the login fails, it will retry up to `maxRetries` times.
 * @param browser
 * @param page
 * @param maxRetries
 * @throws If the login fails after `maxRetries` attempts.
 */
async function loginToPortal(
  browser: Browser,
  page: Page,
  maxRetries: number
): Promise<void> {
  const redirectUrl = await getRedirectUrl(page, maxRetries)
  await setForumCookie(browser, page)

  await page.goto(redirectUrl, {
    waitUntil: 'networkidle0'
  })

  if (page.url().includes('portal.cfx.re')) {
    core.info('Redirected to CFX Portal.')
    return
  }

  throw new Error('Redirect failed. Make sure the provided Cookie is valid.')
}

/**
 * Navigates to the SSO URL and waits for the page to load.
 * If the navigation fails, it will retry up to `maxRetries` times.
 * @param page
 * @param maxRetries
 * @returns {Promise<string>} The redirect URL.
 * @throws If the navigation fails after `maxRetries` attempts.
 */
async function getRedirectUrl(page: Page, maxRetries: number): Promise<string> {
  let loaded = false
  let attempt = 0
  let redirectUrl = null

  while (!loaded && attempt < maxRetries) {
    try {
      core.info('Navigating to SSO URL ...')

      await page.goto(getUrl('SSO'), {
        waitUntil: 'networkidle0'
      })

      core.info('Navigated to SSO URL. Parsing response body ...')

      const responseBody = await page.evaluate(
        () => JSON.parse(document.body.innerText) as SSOResponseBody
      )

      core.debug('Parsed response body.')

      redirectUrl = responseBody.url

      core.info('Redirected to Forum Origin ...')

      const forumUrl = new URL(redirectUrl).origin
      await page.goto(forumUrl)

      loaded = true
    } catch {
      core.info(`Failed to navigate to SSO URL. Retrying in 1 seconds...`)
      await new Promise(resolve => setTimeout(resolve, 1000))
      attempt++
    }
  }

  if (!loaded || redirectUrl == null) {
    throw new Error(
      `Failed to navigate to SSO URL after ${maxRetries} attempts.`
    )
  }

  return redirectUrl
}

/**
 * Sets the cookie for the cfx.re login.
 * @param browser
 * @param page
 * @returns {Promise<void>} Resolves when the cookie has been set.
 */
async function setForumCookie(browser: Browser, page: Page): Promise<void> {
  core.info('Setting cookies ...')

  await browser.setCookie({
    name: '_t',
    value: core.getInput('cookie'),
    domain: 'forum.cfx.re',
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true
  })

  await page.evaluate(() => document.write('Cookie' + document.cookie))

  core.info('Cookies set. Following redirect...')
}

/**
 * Gets the cookies from the browser.
 * @param browser
 * @returns {Promise<string>} Resolves with the cookies as a string.
 */
async function getCookies(browser: Browser): Promise<string> {
  return await browser
    .cookies()
    .then(cookies =>
      cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    )
}

/**
 * Retrieves the zipPath or creates a zip based on the provided parameters.
 * @param assetName - The name of the asset.
 * @param zipPath - The path to the zip file.
 * @param makeZip - Flag indicating whether to create a zip file.
 * @returns {Promise<string>} Resolves with the path to the zip file.
 * @throws If neither zipPath nor makeZip is provided, or if the pre-zip command fails.
 */
async function getZipPath(
  assetName: string,
  zipPath: string,
  makeZip: boolean
): Promise<string> {
  core.debug('Zip path: ' + JSON.stringify(zipPath))
  if (zipPath.length > 0) {
    core.debug('Using provided zip path.')
    return zipPath
  }

  if (!makeZip && zipPath.length == 0) {
    throw new Error(
      'Either zipPath or makeZip must be provided to upload a file.'
    )
  }

  core.info('Creating zip file ...')

  // Clean up github things before zipping
  deleteIfExists('.git/')
  deleteIfExists('.github/')
  deleteIfExists('.vscode/')

  return zipAsset(assetName)
}

/**
 * Starts the re-upload process by uploading the asset in chunks.
 * @param zipPath
 * @param assetId
 * @param chunkSize
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @returns {Promise<[number, number]>} Resolves when the re-upload process is initiated successfully.
 * @throws If the re-upload fails due to errors in the response.
 */
async function startReupload(
  zipPath: string,
  assetId: string,
  chunkSize: number,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string
): Promise<[number, number]> {
  const stats = statSync(zipPath)
  const totalSize = stats.size
  const originalFileName = basename(zipPath)

  core.info('Starting upload ...')

  core.debug(`Total size: ${totalSize}`)
  core.debug(`Original file name: ${originalFileName}`)
  core.debug(`Chunk size (ignored): ${chunkSize}`)
  core.debug(`Beta: ${beta}`)
  core.debug(`Version: ${version}`)
  core.debug(`Changelog: ${changelog}`)

  const reUploadResponse = await axios.post<ReUploadResponse>(
    getUrl('REUPLOAD', { id: assetId }),
    {
      name: originalFileName,
      original_file_name: originalFileName,
      release_candidate: beta,
      version: version,
      changelog: changelog
    },
    {
      headers: {
        Cookie: cookies
      }
    }
  )

  if (reUploadResponse.data.errors !== null) {
    core.debug(JSON.stringify(reUploadResponse.data.errors))
    throw new Error(
      'Failed to re-upload file. See debug logs for more information.'
    )
  }

  return [reUploadResponse.data.asset_id, reUploadResponse.data.version_id]
}

/**
 * Uploads a zip file in chunks to the specified asset.
 * @param zipPath
 * @param assetId
 * @param chunkSize.
 * @param cookies
 * @param beta
 * @param version
 * @param changelog
 * @returns {Promise<number>} Resolves with the uploaded version ID when the upload is complete.
 * @throws If the upload fails at any stage.
 */
async function uploadZip(
  zipPath: string,
  assetId: string,
  chunkSize: number,
  cookies: string,
  beta: boolean,
  version: string,
  changelog: string
): Promise<number> {
  const [assetIdReupload, versionId] = await startReupload(
    zipPath,
    assetId,
    chunkSize,
    cookies,
    beta,
    version,
    changelog
  )

  const totalSize = statSync(zipPath).size
  const begin = await axios.post<BeginUploadResponse>(
    getUrl('BEGIN_UPLOAD', {
      id: assetIdReupload,
      version_id: versionId
    }),
    { size: totalSize },
    {
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookies
      }
    }
  )

  const parts = begin.data.parts ?? []
  if (parts.length === 0) {
    core.debug(JSON.stringify(begin.data))
    throw new Error(
      'Upload start returned no parts. See debug logs for more information.'
    )
  }

  const uploadedParts: UploadedPart[] = []
  const file = await open(zipPath, 'r')

  try {
    for (const [index, part] of parts.entries()) {
      const length = part.byte_range_end - part.byte_range_start
      if (
        !Number.isInteger(part.byte_range_start) ||
        !Number.isInteger(part.byte_range_end) ||
        part.byte_range_start < 0 ||
        length < 0 ||
        part.byte_range_end > totalSize
      ) {
        throw new Error(
          `Upload part ${part.part_number} has an invalid byte range.`
        )
      }

      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(
        buffer,
        0,
        length,
        part.byte_range_start
      )
      if (bytesRead !== length) {
        throw new Error(
          `Could not read the complete byte range for upload part ${part.part_number}.`
        )
      }

      const response = await fetch(part.url, { method: 'PUT', body: buffer })
      const etag = response.headers.get('etag')
      if (!response.ok || !etag) {
        throw new Error(
          `Upload of part ${part.part_number} failed: HTTP ${response.status}${etag ? '' : ', no ETag'}`
        )
      }

      uploadedParts.push({ part_number: part.part_number, etag })
      core.info(`Uploaded part ${index + 1}/${parts.length}`)
    }
  } finally {
    await file.close()
  }

  await completeUpload(assetIdReupload, versionId, cookies, uploadedParts)

  return versionId
}

/**
 * Completes the upload process.
 * @param assetId
 * @param versionId
 * @param cookies
 * @returns {Promise<void>} Resolves when the upload is complete.
 */
async function completeUpload(
  assetId: number,
  versionId: number,
  cookies: string,
  uploadedParts: UploadedPart[]
): Promise<void> {
  await axios.post(
    getUrl('FINALIZE_UPLOAD', { id: assetId, version_id: versionId }),
    { uploaded_parts: uploadedParts },
    {
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookies
      }
    }
  )

  core.info('Upload completed.')
}
