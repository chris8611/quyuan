// 环境配置加载器 - 从服务器获取环境变量配置
(function() {
    // 创建全局环境配置对象
    window.ENV_CONFIG = {
        FRONTEND_API_BASE_URL: 'http://test.hackpro.tech:3000',
        FRONTEND_DEVELOPMENT_API_URL: 'http://localhost:3000',
        FRONTEND_PRODUCTION_API_URL: 'https://your-production-domain.com',
        FRONTEND_TEST_API_URL: 'http://test.hackpro.tech:3000',
        FRONTEND_ENV: 'TEST'
    };

    // 可以通过AJAX从服务器获取环境配置（可选）
    // fetch('/api/config')
    //     .then(response => response.json())
    //     .then(config => {
    //         Object.assign(window.ENV_CONFIG, config);
    //     })
    //     .catch(err => {
    //         console.warn('无法获取服务器环境配置，使用默认配置');
    //     });

    console.log('🌍 [Env Config] 环境配置已加载:', window.ENV_CONFIG);
})();