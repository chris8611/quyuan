// 前端环境配置 - 从环境变量或默认值获取
const CONFIG = {
    // 从环境变量获取API基础URL，如果没有则使用默认值
    API_BASE_URL: window.ENV_CONFIG?.FRONTEND_API_BASE_URL || 'http://localhost:3000',
    
    // 开发环境配置
    DEVELOPMENT: {
        API_BASE_URL: window.ENV_CONFIG?.FRONTEND_DEVELOPMENT_API_URL || 'http://localhost:3000'
    },
    
    // 生产环境配置
    PRODUCTION: {
        API_BASE_URL: window.ENV_CONFIG?.FRONTEND_PRODUCTION_API_URL || 'https://your-production-domain.com'
    },
    
    // 测试环境配置
    TEST: {
        API_BASE_URL: window.ENV_CONFIG?.FRONTEND_TEST_API_URL || 'http://test.hackpro.tech:3000'
    }
};

// 根据当前环境自动选择配置
// 从环境变量获取当前环境，如果没有则使用默认值
const ENV = window.ENV_CONFIG?.FRONTEND_ENV || 'TEST'; // 可以改为 'PRODUCTION' 或 'TEST'
const CURRENT_CONFIG = CONFIG[ENV] || CONFIG.TEST;

// 导出配置
window.APP_CONFIG = {
    API_BASE_URL: CURRENT_CONFIG.API_BASE_URL,
    
    // 便捷方法：构建完整的API URL
    getApiUrl: function(path) {
        // 确保path以/开头
        if (!path.startsWith('/')) {
            path = '/' + path;
        }
        return this.API_BASE_URL + path;
    },
    
    // 便捷方法：构建上传文件的URL
    getUploadUrl: function(filename) {
        return this.API_BASE_URL + '/uploads/' + filename;
    }
};

console.log('🔧 [Config] 环境配置已加载:', ENV, window.APP_CONFIG.API_BASE_URL);