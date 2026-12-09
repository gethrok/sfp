if (process.env.NODE_ENV !== 'production' && process.env.HUSKY !== '0' && require('node:fs').existsSync('.git')) {
    require('husky').default();
}
