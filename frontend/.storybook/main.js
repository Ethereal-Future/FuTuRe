/** @type { import('@storybook/react-vite').StorybookConfig } */
const config = {
  stories: [
    '../src/design-system/**/*.mdx',
    '../src/design-system/**/*.stories.@(js|jsx|ts|tsx)',
    '../src/components/**/*.mdx',
    '../src/components/**/*.stories.@(js|jsx|ts|tsx)',
  ],
  addons: [
    '@storybook/addon-essentials',
    '@storybook/addon-a11y',
    '@storybook/addon-interactions',
  ],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  features: {
    interactionsDebugger: true,
  },
  docs: {
    autodocs: 'tag',
  },
  testRunner: {
    // @storybook/test-runner integration for visual regression checks
    // Run with: npx test-storybook --url http://localhost:6006
    // CI uses --ci flag to fail on visual diffs / test failures.
    testRunnerConfig: '.storybook/test-runner.js',
  },
};

export default config;