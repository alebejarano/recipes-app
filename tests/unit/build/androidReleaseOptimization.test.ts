import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileModsAsync, type ConfigPlugin } from '@expo/config-plugins'

const withAndroidReleaseOptimization = jest.requireActual('../../../plugins/with-android-release-optimization') as ConfigPlugin

let projectRoot: string
beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), 'android-release-config-test-'))
    await mkdir(join(projectRoot, 'android', 'app'), { recursive: true })
    await writeFile(join(projectRoot, 'android', 'gradle.properties'), [
        '# Preserve unrelated native settings',
        'android.enableMinifyInReleaseBuilds=true',
        'android.enableShrinkResourcesInReleaseBuilds=true',
        'android.enableR8.fullMode=false',
        'android.enableR8.fullMode=false',
        'android.r8.optimizedResourceShrinking=false',
        'hermesEnabled=true',
        '',
    ].join('\n'))
})
afterEach(async () => { await rm(projectRoot, { recursive: true, force: true }) })

async function applyPlugin() {
    const config = withAndroidReleaseOptimization({ name: 'Test', slug: 'test' })
    await compileModsAsync(config, { projectRoot, platforms: ['android'] })
}

it.each(["'", '"'])('enables optimization in real Expo mods with %s quoted Gradle defaults and survives repeated prebuilds', async (quote) => {
    const gradle = `android { buildTypes { release {
        minifyEnabled true
        shrinkResources true
        proguardFiles getDefaultProguardFile(${quote}proguard-android.txt${quote}), "proguard-rules.pro"
    } } }`
    const gradlePath = join(projectRoot, 'android', 'app', 'build.gradle')
    await writeFile(gradlePath, gradle)
    await applyPlugin()
    const firstGradle = await readFile(gradlePath, 'utf8')
    const propertiesPath = join(projectRoot, 'android', 'gradle.properties')
    const firstProperties = await readFile(propertiesPath, 'utf8')
    expect(firstGradle).toContain('getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"')
    expect(firstGradle).toContain('minifyEnabled true')
    expect(firstGradle).toContain('shrinkResources true')
    expect(firstProperties).toContain('android.enableMinifyInReleaseBuilds=true')
    expect(firstProperties).toContain('android.enableShrinkResourcesInReleaseBuilds=true')
    expect(firstProperties).toContain('hermesEnabled=true')
    expect(firstProperties.match(/^android.enableR8.fullMode=/gm)).toHaveLength(1)
    expect(firstProperties).toContain('android.enableR8.fullMode=true')
    expect(firstProperties).toContain('android.r8.optimizedResourceShrinking=true')
    await applyPlugin()
    expect(await readFile(gradlePath, 'utf8')).toBe(firstGradle)
    expect(await readFile(propertiesPath, 'utf8')).toBe(firstProperties)
})

it('requires a review if a future native template no longer exposes the expected R8 configuration', async () => {
    await writeFile(join(projectRoot, 'android', 'app', 'build.gradle'), 'android { buildTypes { release {} } }')
    await expect(applyPlugin()).rejects.toThrow('review the generated app Gradle ProGuard configuration')
})
