/* eslint-disable @typescript-eslint/unbound-method */
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import {
  registerAxiosMock,
  registerCoreMock,
  resetPackageMocks
} from './helpers/mocks.js'

const utilsMock = {
  deleteIfExists: jest.fn(),
  resolveAssetId: jest.fn(),
  getEnv: jest.fn(),
  getUrl: jest.fn(),
  preparePuppeteer: jest.fn(),
  zipAsset: jest.fn(),
  isBetaAsset: jest.fn(),
  getFxManifestVersion: jest.fn(),
  getChangelog: jest.fn(),
  getAssetVersions: jest.fn(),
  deleteAssetVersion: jest.fn()
}

const fsMock = {
  statSync: jest.fn(),
  open: jest.fn()
}

function mockEmptyUpload(): void {
  fsMock.statSync.mockReturnValue({ size: 0 })
  fsMock.open.mockResolvedValue({
    read: jest.fn().mockResolvedValue({
      bytesRead: 0,
      buffer: Buffer.alloc(0)
    }),
    close: jest.fn().mockResolvedValue(undefined)
  })
}

const fetchMock = jest.fn()
globalThis.fetch = fetchMock as typeof fetch

registerCoreMock()
registerAxiosMock()
jest.unstable_mockModule('../src/utils.js', () => utilsMock)
jest.unstable_mockModule('fs', () => {
  const actualFs = jest.requireActual<typeof import('fs')>('fs')
  return {
    ...actualFs,
    statSync: fsMock.statSync
  }
})
jest.unstable_mockModule('fs/promises', () => ({ open: fsMock.open }))

const core = await import('@actions/core')
const main = await import('../src/main.js')
const puppeteer = (await import('puppeteer')).default
const utils = await import('../src/utils.js')
const axios = (await import('axios')).default
const fs = await import('fs')

describe('main', () => {
  let browserMock: {
    newPage: jest.Mock
    close: jest.Mock
    setCookie: jest.Mock
    cookies: jest.Mock
  }
  let pageMock: {
    goto: jest.Mock
    evaluate: jest.Mock
    url: jest.Mock
    close: jest.Mock
  }

  beforeEach(() => {
    resetPackageMocks()
    Object.values(utilsMock).forEach(mock => mock.mockReset())
    Object.values(fsMock).forEach(mock => mock.mockReset())
    mockEmptyUpload()
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ etag: '"etag-1"' })
    })

    pageMock = {
      goto: jest.fn(),
      evaluate: jest.fn(),
      url: jest.fn().mockReturnValue('https://portal.cfx.re'),
      close: jest.fn()
    }

    browserMock = {
      newPage: jest.fn().mockResolvedValue(pageMock),
      close: jest.fn(),
      setCookie: jest.fn(),
      cookies: jest
        .fn()
        .mockResolvedValue([{ name: '_t', value: 'test-cookie' }])
    }
    ;(puppeteer.launch as jest.Mock).mockResolvedValue(browserMock)
    ;(utils.preparePuppeteer as jest.Mock).mockResolvedValue('/chrome')
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '3'
        case 'makeZip':
          return 'false'
        case 'skipUpload':
          return 'false'
        case 'deleteOlderVersions':
          return 'false'
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })
    ;(utils.getUrl as jest.Mock).mockImplementation((type: string) => {
      if (type === 'SSO') return 'https://sso-url'
      return `https://api/${type}`
    })
    ;(axios.post as jest.Mock)
      .mockResolvedValueOnce({
        data: { asset_id: 123, version_id: 456, errors: null }
      })
      .mockResolvedValueOnce({
        data: {
          parts: [
            {
              part_number: 1,
              url: 'https://storage.example/part-1',
              byte_range_start: 0,
              byte_range_end: 0
            }
          ]
        }
      })
      .mockResolvedValue({ data: {} })
  })

  it('should fail if chunkSize is not a number', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'chunkSize') return 'invalid'
      return ''
    })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'Invalid chunk size. Must be a number.'
    )
  })

  it('should fail if maxRetries is not a number', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'maxRetries') return 'invalid'
      if (name === 'chunkSize') return '1024'
      return ''
    })

    await main.run()

    expect(core.setFailed).toHaveBeenCalledWith(
      'Invalid max retries. Must be a number.'
    )
  })

  it('should set beta to true if beta input is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'beta':
          return 'true'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 0 })
    await main.run()

    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      expect.stringContaining('REUPLOAD'),
      expect.objectContaining({ release_candidate: true }),
      expect.anything()
    )
  })

  it('should use the short commit SHA as the version when enabled', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'useShaVersion':
          return 'true'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getEnv as jest.Mock).mockReturnValue(
      'fc36df5123456789abcdef0123456789abcdef01'
    )
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    await main.run()

    expect(utils.getEnv).toHaveBeenCalledWith('GITHUB_SHA')
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      expect.stringContaining('REUPLOAD'),
      expect.objectContaining({ version: 'fc36df5' }),
      expect.anything()
    )
    expect(utils.getFxManifestVersion).not.toHaveBeenCalled()
  })

  it('should successfully complete the upload flow', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return 'false'
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(fs.statSync as jest.Mock).mockReturnValue({ size: 6 })
    const uploadData = Buffer.from('abcdef')
    fsMock.open.mockImplementation(async () => {
      await Promise.resolve()
      return {
        read: async (
          buffer: Buffer,
          _offset: number,
          length: number,
          position: number
        ) => {
          await Promise.resolve()
          return {
            bytesRead: uploadData.copy(buffer, 0, position, position + length),
            buffer
          }
        },
        close: jest.fn().mockResolvedValue(undefined)
      }
    })
    ;(axios.post as jest.Mock).mockReset()
    ;(axios.post as jest.Mock)
      .mockResolvedValueOnce({
        data: { asset_id: 123, version_id: 456, errors: null }
      })
      .mockResolvedValueOnce({
        data: {
          parts: [
            {
              part_number: 1,
              url: 'https://storage.example/part-1',
              byte_range_start: 0,
              byte_range_end: 3
            },
            {
              part_number: 2,
              url: 'https://storage.example/part-2',
              byte_range_start: 3,
              byte_range_end: 6
            }
          ]
        }
      })
      .mockResolvedValue({ data: {} })
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"etag-part-1"' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"etag-part-2"' })
      })

    await main.run()

    expect(utils.preparePuppeteer).toHaveBeenCalled()
    expect(puppeteer.launch as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({
        executablePath: '/chrome'
      })
    )
    expect(pageMock.goto).toHaveBeenCalledWith(
      'https://sso-url',
      expect.anything()
    )
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      'https://api/REUPLOAD',
      expect.not.objectContaining({
        chunk_count: expect.anything(),
        chunk_size: expect.anything(),
        total_size: expect.anything()
      }),
      expect.anything()
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      'https://api/BEGIN_UPLOAD',
      { size: 6 },
      expect.objectContaining({
        headers: expect.objectContaining({ Cookie: '_t=test-cookie' })
      })
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://storage.example/part-1',
      {
        method: 'PUT',
        body: Buffer.from('abc')
      }
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://storage.example/part-2',
      {
        method: 'PUT',
        body: Buffer.from('def')
      }
    )
    expect(axios.post as jest.Mock).toHaveBeenCalledWith(
      'https://api/FINALIZE_UPLOAD',
      {
        uploaded_parts: [
          { part_number: 1, etag: '"etag-part-1"' },
          { part_number: 2, etag: '"etag-part-2"' }
        ]
      },
      expect.objectContaining({
        headers: expect.objectContaining({ Cookie: '_t=test-cookie' })
      })
    )
    expect(browserMock.close).toHaveBeenCalled()
  })

  it('should resolve assetId from assetName if assetId is not provided', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetName':
          return 'my-asset'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.resolveAssetId as jest.Mock).mockResolvedValue('789')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    await main.run()

    expect(utils.resolveAssetId as jest.Mock).toHaveBeenCalledWith(
      'my-asset',
      expect.anything()
    )
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
  })

  it('should use provided zipPath and not call zipAsset', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'provided.zip'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    await main.run()

    expect(utils.zipAsset).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(
      'Redirected to CFX Portal. Uploading file ...'
    )
  })

  it('should delete older versions if deleteOlderVersions is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'cookie':
          return 'test-cookie'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        case 'deleteOlderVersions':
          return 'true'
        case 'makeZip':
        case 'skipUpload':
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(utils.getAssetVersions as jest.Mock).mockResolvedValue([
      { id: 456, version: '1.0.0' },
      { id: 111, version: '0.9.0' }
    ])

    await main.run()

    expect(core.info).toHaveBeenCalledWith('Deleting older versions ...')
    expect(utils.deleteAssetVersion).toHaveBeenCalledWith(
      '123',
      111,
      expect.anything()
    )
    expect(utils.deleteAssetVersion).not.toHaveBeenCalledWith(
      '123',
      456,
      expect.anything()
    )
  })

  it('should refuse to delete versions if the uploaded version is not listed', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        case 'deleteOlderVersions':
          return 'true'
        case 'makeZip':
        case 'skipUpload':
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(utils.getAssetVersions as jest.Mock).mockResolvedValue([
      { id: 111, version: '0.9.0' }
    ])

    await main.run()

    expect(utils.deleteAssetVersion).not.toHaveBeenCalled()
    expect(core.setFailed).toHaveBeenCalledWith(
      'Uploaded version 456 was not found in the asset version list; refusing to delete versions.'
    )
  })

  it('should stop cleanup when CFX rejects deleting the last version', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      switch (name) {
        case 'assetId':
          return '123'
        case 'zipPath':
          return 'test.zip'
        case 'chunkSize':
          return '1024'
        case 'maxRetries':
          return '1'
        case 'deleteOlderVersions':
          return 'true'
        case 'makeZip':
        case 'skipUpload':
        case 'beta':
          return 'false'
        default:
          return ''
      }
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')
    ;(utils.getChangelog as jest.Mock).mockReturnValue('test changelog')
    ;(utils.getAssetVersions as jest.Mock).mockResolvedValue([
      { id: 456, version: '1.0.0' },
      { id: 111, version: '0.9.0' },
      { id: 110, version: '0.8.0' }
    ])

    const conflict = new Error(
      'Request failed with status code 409'
    ) as Error & {
      response: { status: number; data: { error: string } }
    }
    conflict.response = {
      status: 409,
      data: { error: 'cannot delete last version' }
    }
    ;(utils.deleteAssetVersion as jest.Mock).mockRejectedValue(conflict)
    ;(axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true)

    await main.run()

    expect(utils.deleteAssetVersion).toHaveBeenCalledTimes(1)
    expect(utils.deleteAssetVersion).toHaveBeenCalledWith(
      '123',
      111,
      expect.anything()
    )
    expect(core.warning).toHaveBeenCalledWith(
      'CFX Portal refused to delete version 111 because it is the last version. Stopping version cleanup.'
    )
    expect(core.setFailed).not.toHaveBeenCalled()
  })

  it('should skip upload if skipUpload is true', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'skipUpload') return 'true'
      if (name === 'chunkSize') return '1024'
      if (name === 'maxRetries') return '1'
      return ''
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')

    await main.run()

    expect(core.info).toHaveBeenCalledWith('Redirected to CFX Portal.')
    expect(core.info).toHaveBeenCalledWith('Skipping upload...')
    expect(axios.post).not.toHaveBeenCalled()
  })

  it('should handle axios errors gracefully', async () => {
    ;(core.getInput as jest.Mock).mockImplementation((name: string) => {
      if (name === 'chunkSize') return '1024'
      if (name === 'maxRetries') return '1'
      if (name === 'assetId') return '123'
      if (name === 'zipPath') return 'test.zip'
      return ''
    })

    pageMock.evaluate.mockResolvedValueOnce({ url: 'https://forum-redirect' })
    pageMock.url.mockReturnValue('https://portal.cfx.re')

    const mockError = new Error('API Error')
    const axiosError = mockError as unknown as {
      response: { status: number; data: { message: string } }
    }
    axiosError.response = {
      status: 500,
      data: { message: 'Internal Server Error' }
    }
    ;(axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true)
    ;(axios.post as jest.Mock).mockReset()
    ;(axios.post as jest.Mock).mockRejectedValueOnce(axiosError)
    ;(utils.getFxManifestVersion as jest.Mock).mockReturnValue('1.0.0')

    await main.run()

    expect(core.error).toHaveBeenCalledWith(
      expect.stringContaining('API Request failed [500]')
    )
  })
})
