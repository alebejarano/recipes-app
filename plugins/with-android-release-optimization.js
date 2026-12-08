const { createRunOncePlugin, withAppBuildGradle, withGradleProperties } = require('@expo/config-plugins')

function withAndroidReleaseOptimization(config) {
  config = withAppBuildGradle(config, (modConfig) => {
    const contents = modConfig.modResults.contents.replace(
      /getDefaultProguardFile\(\s*(["'])proguard-android\.txt\1\s*\)/g,
      'getDefaultProguardFile("proguard-android-optimize.txt")',
    )
    if (!contents.includes('proguard-android-optimize.txt')) {
      throw new Error('Cannot enable Android release optimization: review the generated app Gradle ProGuard configuration.')
    }
    modConfig.modResults.contents = contents
    return modConfig
  })

  return withGradleProperties(config, (modConfig) => {
    // AGP 8.12/8.13 support the optimized resource pipeline but don't enable
    // it by default. Keep the Expo-supported toolchain instead of forcing AGP 9.
    const properties = {
      'android.r8.optimizedResourceShrinking': 'true',
      'android.enableR8.fullMode': 'true',
    }
    modConfig.modResults = modConfig.modResults.filter((item) =>
      item.type !== 'property' || !Object.hasOwn(properties, item.key)
    )
    for (const [key, value] of Object.entries(properties)) {
      modConfig.modResults.push({ type: 'property', key, value })
    }
    return modConfig
  })
}

module.exports = createRunOncePlugin(withAndroidReleaseOptimization, 'with-android-release-optimization', '1.0.0')
