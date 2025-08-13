/**
 * Genesys Cloud Function for Rules-Based Routing
 * Version: 3.0.0
 * 
 * This function retrieves routing rules from a Genesys Cloud Data Table
 * and processes them through a rules engine to determine call routing.
 * 
 * No external dependencies - uses native Node.js https module for API calls
 * 
 * Required Data Table Structure:
 * - Table ID: 8d693c19-edea-410d-b3a7-5afd6f45b3c2
 * - Columns: key (string), version (number), description (string), rules (string/JSON), isActive (boolean)
 * 
 * Required OAuth Credentials (passed via headers or clientContext):
 * - gcClientId: Genesys Cloud OAuth Client ID
 * - gcClientSecret: Genesys Cloud OAuth Client Secret
 * - domain: Genesys Cloud domain (e.g., "mypurecloud.com")
 */

const https = require('https');

// --- Enhanced Logger Utility ---
/**
 * A structured JSON logger for debugging and monitoring.
 * @param {string} requestId - A unique ID for tracing a single function invocation.
 */
const createLogger = (requestId = 'N/A') => {
    const log = (level, message, details = {}) => {
        const logEntry = {
            timestamp: new Date().toISOString(),
            requestId,
            level,
            message,
            ...details,
        };
        console.log(JSON.stringify(logEntry));
    };

    return {
        info: (message, details) => log('INFO', message, details),
        warn: (message, details) => log('WARN', message, details),
        error: (message, details) => log('ERROR', message, details),
        debug: (message, details) => log('DEBUG', message, details),
    };
};

// --- Configuration Constants ---
const DATA_TABLE_ID = '8d693c19-edea-410d-b3a7-5afd6f45b3c2';
const CACHE_TTL = 60000; // 1 minute cache for rules
const MAX_INPUT_KEYS = 10; // Maximum allowed input key-value pairs

// Global cache for rules configuration
const cache = {
    rules: null,
    rulesTimestamp: 0,
    accessToken: null,
    tokenExpiry: 0
};

// --- OAuth and API Functions ---

/**
 * Make HTTPS request helper
 * @param {Object} options - Request options
 * @param {string} data - Request body data
 * @returns {Promise<Object>} Response data
 */
function httpsRequest(options, data = null) {
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let responseData = '';
            
            res.on('data', (chunk) => {
                responseData += chunk;
            });
            
            res.on('end', () => {
                try {
                    const parsed = responseData ? JSON.parse(responseData) : {};
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve({ data: parsed, status: res.statusCode });
                    } else {
                        const error = new Error(`HTTP ${res.statusCode}: ${parsed.message || responseData}`);
                        error.response = { data: parsed, status: res.statusCode };
                        reject(error);
                    }
                } catch (error) {
                    const parseError = new Error(`Failed to parse response: ${responseData}`);
                    parseError.response = { data: responseData, status: res.statusCode };
                    reject(parseError);
                }
            });
        });
        
        req.on('error', reject);
        
        if (data) {
            req.write(data);
        }
        
        req.end();
    });
}

/**
 * Obtains a Genesys Cloud OAuth token using client credentials
 * @param {string} domain - The Genesys Cloud domain
 * @param {Object} credentials - Object containing gcClientId and gcClientSecret
 * @param {Object} logger - Logger instance
 * @returns {Promise<string>} Access token
 */
async function getGenesysCloudToken(domain, credentials, logger) {
    const now = Date.now();
    
    // Check if we have a valid cached token
    if (cache.accessToken && cache.tokenExpiry > now) {
        logger.info('Using cached access token');
        return cache.accessToken;
    }
    
    logger.info('Attempting to get Genesys Cloud OAuth token');
    const gcClientId = credentials?.gcClientId;
    const gcClientSecret = credentials?.gcClientSecret;

    if (!gcClientId || !gcClientSecret) {
        logger.error('Missing Genesys Cloud credentials');
        throw new Error('Missing gcClientId or gcClientSecret for Genesys Cloud API call');
    }

    const authString = Buffer.from(`${gcClientId}:${gcClientSecret}`).toString('base64');
    const postData = 'grant_type=client_credentials';
    
    const options = {
        hostname: `login.${domain}`,
        path: '/oauth/token',
        method: 'POST',
        headers: {
            'Authorization': `Basic ${authString}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(postData)
        }
    };
    
    logger.info('Requesting token', { hostname: options.hostname, clientId: gcClientId });

    try {
        const response = await httpsRequest(options, postData);
        const accessToken = response.data.access_token;
        
        if (!accessToken) {
            logger.error('Failed to obtain access token from Genesys Cloud. Token was empty.');
            throw new Error('Failed to obtain access token from Genesys Cloud');
        }

        // Cache the token with 5 minutes safety margin before expiry
        cache.accessToken = accessToken;
        cache.tokenExpiry = now + ((response.data.expires_in - 300) * 1000);
        
        logger.info('Successfully obtained Genesys Cloud access token');
        return accessToken;
    } catch (err) {
        logger.error('Failed to obtain Genesys Cloud OAuth token', {
            errorMessage: err.message,
            responseData: err.response?.data
        });
        throw new Error('Failed to obtain Genesys Cloud OAuth token: ' + err.message);
    }
}

/**
 * Validates that rules have proper structure with defaultDestination
 * @param {Object} rulesConfig - Rules configuration to validate
 * @param {Object} logger - Logger instance
 * @returns {boolean} Whether rules are valid
 */
function validateRulesConfig(rulesConfig, logger) {
    if (!rulesConfig.rules || !Array.isArray(rulesConfig.rules) || rulesConfig.rules.length === 0) {
        logger.error('Rules configuration must contain at least one rule');
        return false;
    }
    
    let hasValidFallback = false;
    
    for (const rule of rulesConfig.rules) {
        if (!rule.defaultDestination) {
            logger.warn(`Rule "${rule.name}" is missing defaultDestination field`);
        } else {
            hasValidFallback = true;
        }
        
        if (!rule.name || !rule.conditions || !rule.event) {
            logger.error(`Rule is missing required fields`, { rule: JSON.stringify(rule) });
            return false;
        }
    }
    
    if (!hasValidFallback) {
        logger.error('At least one rule must have a defaultDestination for fallback');
        return false;
    }
    
    logger.info('Rules configuration validation successful');
    return true;
}

/**
 * Loads rules configuration from Genesys Data Table
 * @param {string} domain - The Genesys Cloud domain
 * @param {string} accessToken - Valid OAuth access token
 * @param {Object} logger - Logger instance
 * @returns {Promise<Object>} Rules configuration object
 */
async function loadRulesFromDataTable(domain, accessToken, logger) {
    const now = Date.now();
    
    // Check cache validity
    if (cache.rules && (now - cache.rulesTimestamp) < CACHE_TTL) {
        logger.info('Using cached rules configuration');
        return cache.rules;
    }
    
    logger.info('Loading rules from Data Table', { tableId: DATA_TABLE_ID });
    
    try {
        // Step 1: Fetch all row keys from the data table
        const listOptions = {
            hostname: `api.${domain}`,
            path: `/api/v2/flows/datatables/${DATA_TABLE_ID}/rows`,
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            }
        };
        
        logger.info('Fetching data table row keys', { hostname: listOptions.hostname, path: listOptions.path });
        
        const listResponse = await httpsRequest(listOptions);
        
        logger.debug('Data table list response received', { 
            totalRows: listResponse.data?.entities?.length || 0 
        });
        
        if (!listResponse.data?.entities || listResponse.data.entities.length === 0) {
            throw new Error('No rows found in Data Table');
        }
        
        // Step 2: Fetch each row's data in parallel to find the active one
        logger.info('Fetching individual row data to find active configuration');
        
        // Fetch all rows in parallel for better performance
        const rowPromises = listResponse.data.entities.map(async (rowRef) => {
            const rowOptions = {
                hostname: `api.${domain}`,
                path: `/api/v2/flows/datatables/${DATA_TABLE_ID}/rows/${rowRef.key}?showbrief=false`,
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                }
            };
            
            try {
                const rowResponse = await httpsRequest(rowOptions);
                return rowResponse.data;
            } catch (rowError) {
                logger.warn(`Failed to fetch row ${rowRef.key}`, {
                    error: rowError.message
                });
                return null;
            }
        });
        
        const allRows = await Promise.all(rowPromises);
        
        // Find the active row
        const activeRow = allRows.find(row => {
            if (!row) return false;
            
            logger.debug(`Checking row ${row.key}`, {
                isActive: row.isActive,
                version: row.version,
                description: row.description
            });
            
            return row.isActive === true || row.isActive === 'true' || row.isActive === 'True';
        });
        
        if (!activeRow) {
            logger.error('No active rules found after checking all rows');
            throw new Error('No active rules configuration found with isActive=true');
        }
        
        logger.info(`Using active rules configuration`, {
            key: activeRow.key,
            version: activeRow.version,
            description: activeRow.description
        });
        
        // Parse the rules JSON
        let rulesConfig;
        try {
            rulesConfig = JSON.parse(activeRow.rules);
        } catch (parseError) {
            logger.error('Failed to parse rules JSON', {
                error: parseError.message,
                rulesContent: activeRow.rules?.substring(0, 200)
            });
            throw new Error('Invalid JSON in rules column: ' + parseError.message);
        }
        
        // Validate the loaded rules
        if (!validateRulesConfig(rulesConfig, logger)) {
            throw new Error('Loaded rules failed validation');
        }
        
        // Add metadata for logging
        rulesConfig._version = activeRow.version;
        rulesConfig._description = activeRow.description;
        rulesConfig._key = activeRow.key;
        
        // Update cache
        cache.rules = rulesConfig;
        cache.rulesTimestamp = now;
        
        logger.info('Successfully loaded and cached rules configuration', {
            version: rulesConfig._version,
            rulesCount: rulesConfig.rules.length
        });
        
        return rulesConfig;
    } catch (error) {
        logger.error('Failed to load rules from data table', {
            errorMessage: error.message,
            status: error.response?.status,
            responseData: error.response?.data
        });
        throw error;
    }
}

/**
 * Get the fallback destination from the lowest priority rule
 * @param {Object} rulesConfig - Rules configuration
 * @param {Object} logger - Logger instance
 * @returns {string} Fallback destination
 */
function getFallbackDestination(rulesConfig, logger) {
    if (!rulesConfig || !rulesConfig.rules || rulesConfig.rules.length === 0) {
        logger.warn('No rules configuration available, using system default');
        return 'Voice_Default_Queue';
    }
    
    // Sort rules by priority (ascending - lowest priority first)
    const sortedRules = [...rulesConfig.rules].sort((a, b) => {
        const priorityA = typeof a.priority === 'number' ? a.priority : 999;
        const priorityB = typeof b.priority === 'number' ? b.priority : 999;
        return priorityA - priorityB;
    });
    
    // Find the first rule with a defaultDestination
    for (const rule of sortedRules) {
        if (rule.defaultDestination) {
            logger.info(`Using fallback destination from rule "${rule.name}"`, {
                destination: rule.defaultDestination
            });
            return rule.defaultDestination;
        }
    }
    
    // Ultimate fallback if no rules have defaultDestination
    logger.warn('No rule has defaultDestination, using system default');
    return 'Voice_Default_Queue';
}

// ===== EMBEDDED RULES ENGINE IMPLEMENTATION =====
// Core Engine Classes - Unchanged from original implementation

// Core Engine Classes
class EventEmitter {
    constructor() {
        this.events = {};
    }

    on(event, callback) {
        if (!this.events[event]) {
            this.events[event] = [];
        }
        this.events[event].push(callback);
        return this;
    }

    emit(event, ...args) {
        if (this.events[event]) {
            this.events[event].forEach(callback => callback(...args));
        }
        return this;
    }

    emitAsync(event, ...args) {
        if (this.events[event]) {
            const promises = this.events[event].map(callback => {
                const result = callback(...args);
                return Promise.resolve(result);
            });
            return Promise.all(promises);
        }
        return Promise.resolve([]);
    }
}

// Utility functions
function deepClone(obj) {
    if (obj === null || typeof obj !== "object") return obj;
    if (obj instanceof Date) return new Date(obj.getTime());
    if (obj instanceof Array) return obj.map(item => deepClone(item));
    if (typeof obj === "object") {
        const clonedObj = {};
        for (const key in obj) {
            if (obj.hasOwnProperty(key)) {
                clonedObj[key] = deepClone(obj[key]);
            }
        }
        return clonedObj;
    }
}

function simpleHash(obj) {
    const str = JSON.stringify(obj);
    let hash = 0;
    if (str.length === 0) return hash.toString();
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return Math.abs(hash).toString(16);
}

function jsonPath(obj, path) {
    if (!path || path === '$') return obj;
    
    if (path.startsWith('$.')) {
        path = path.substring(2);
    } else if (path.startsWith('$')) {
        path = path.substring(1);
    }
    
    if (path.includes('[*]')) {
        const parts = path.split('[*]');
        const beforeArray = parts[0];
        const afterArray = parts[1];
        
        let current = obj;
        if (beforeArray) {
            current = beforeArray.split('.').reduce((curr, key) => curr && curr[key], current);
        }
        
        if (Array.isArray(current)) {
            return current.map(item => {
                if (afterArray) {
                    return afterArray.split('.').filter(k => k).reduce((curr, key) => curr && curr[key], item);
                }
                return item;
            });
        }
        return undefined;
    }
    
    if (path.includes('[') && path.includes(']')) {
        const regex = /([^[\]]+)|\[(\d+)\]/g;
        const keys = [];
        let match;
        while ((match = regex.exec(path)) !== null) {
            if (match[1]) keys.push(match[1]);
            if (match[2]) keys.push(parseInt(match[2]));
        }
        return keys.reduce((current, key) => current && current[key], obj);
    }
    
    return path.split('.').reduce((current, key) => {
        if (current && key.startsWith("'") && key.endsWith("'")) {
            key = key.slice(1, -1);
        }
        return current && current[key];
    }, obj);
}

class Fact {
    constructor(id, valueOrMethod, options = {}) {
        this.id = id;
        this.priority = parseInt(options.priority || 1, 10);
        this.options = { cache: true, ...options };
        
        if (typeof valueOrMethod !== 'function') {
            this.value = valueOrMethod;
            this.type = 'CONSTANT';
        } else {
            this.calculationMethod = valueOrMethod;
            this.type = 'DYNAMIC';
        }
        
        if (!this.id) throw new Error('factId required');
        this.cacheKeyMethod = this.defaultCacheKeys;
    }

    static get CONSTANT() { return 'CONSTANT'; }
    static get DYNAMIC() { return 'DYNAMIC'; }

    isConstant() { return this.type === Fact.CONSTANT; }
    isDynamic() { return this.type === Fact.DYNAMIC; }

    calculate(params, almanac) {
        if (Object.prototype.hasOwnProperty.call(this, 'value')) {
            return this.value;
        }
        return this.calculationMethod(params, almanac);
    }

    defaultCacheKeys(id, params) {
        return { params, id };
    }

    getCacheKey(params) {
        if (this.options.cache === true) {
            const cacheProperties = this.cacheKeyMethod(this.id, params);
            return simpleHash(cacheProperties);
        }
        return null;
    }
}

class Operator {
    constructor(name, cb, factValueValidator) {
        this.name = String(name);
        if (!name) throw new Error('Missing operator name');
        if (typeof cb !== 'function') throw new Error('Missing operator callback');
        this.cb = cb;
        this.factValueValidator = factValueValidator || (() => true);
    }

    evaluate(factValue, jsonValue) {
        return this.factValueValidator(factValue) && this.cb(factValue, jsonValue);
    }
}

class OperatorDecorator {
    constructor(name, cb, factValueValidator) {
        this.name = String(name);
        if (!name) throw new Error('Missing decorator name');
        if (typeof cb !== 'function') throw new Error('Missing decorator callback');
        this.cb = cb;
        this.factValueValidator = factValueValidator || (() => true);
    }

    decorate(operator) {
        const next = operator.evaluate.bind(operator);
        return new Operator(
            `${this.name}:${operator.name}`,
            (factValue, jsonValue) => this.cb(factValue, jsonValue, next),
            this.factValueValidator
        );
    }
}

class OperatorMap {
    constructor() {
        this.operators = new Map();
        this.decorators = new Map();
    }

    addOperator(operatorOrName, cb) {
        let operator;
        if (operatorOrName instanceof Operator) {
            operator = operatorOrName;
        } else {
            operator = new Operator(operatorOrName, cb);
        }
        this.operators.set(operator.name, operator);
    }

    removeOperator(operatorOrName) {
        let operatorName = operatorOrName instanceof Operator ? operatorOrName.name : operatorOrName;
        const suffix = ':' + operatorName;
        
        Array.from(this.operators.keys()).forEach(name => {
            if (name.endsWith(suffix)) {
                this.operators.delete(name);
            }
        });
        
        return this.operators.delete(operatorName);
    }

    addOperatorDecorator(decoratorOrName, cb) {
        let decorator;
        if (decoratorOrName instanceof OperatorDecorator) {
            decorator = decoratorOrName;
        } else {
            decorator = new OperatorDecorator(decoratorOrName, cb);
        }
        this.decorators.set(decorator.name, decorator);
    }

    removeOperatorDecorator(decoratorOrName) {
        let decoratorName = decoratorOrName instanceof OperatorDecorator ? decoratorOrName.name : decoratorOrName;
        const prefix = decoratorName + ':';
        
        Array.from(this.operators.keys()).forEach(name => {
            if (name.includes(prefix)) {
                this.operators.delete(name);
            }
        });
        
        return this.decorators.delete(decoratorName);
    }

    get(name) {
        const decorators = [];
        let opName = name;
        
        while (!this.operators.has(opName)) {
            const firstDecoratorIndex = opName.indexOf(':');
            if (firstDecoratorIndex > 0) {
                const decoratorName = opName.slice(0, firstDecoratorIndex);
                const decorator = this.decorators.get(decoratorName);
                if (!decorator) return null;
                
                decorators.unshift(decorator);
                opName = opName.slice(firstDecoratorIndex + 1);
            } else {
                return null;
            }
        }

        let op = this.operators.get(opName);
        
        decorators.forEach(decorator => {
            op = decorator.decorate(op);
            this.operators.set(op.name, op);
        });
        
        return op;
    }
}

class Condition {
    constructor(properties) {
        if (!properties) throw new Error('Condition: constructor options required');
        
        const booleanOperator = Condition.booleanOperator(properties);
        Object.assign(this, properties);
        
        if (booleanOperator) {
            const subConditions = properties[booleanOperator];
            const subConditionsIsArray = Array.isArray(subConditions);
            
            if (booleanOperator !== 'not' && !subConditionsIsArray) {
                throw new Error(`"${booleanOperator}" must be an array`);
            }
            if (booleanOperator === 'not' && subConditionsIsArray) {
                throw new Error(`"${booleanOperator}" cannot be an array`);
            }
            
            this.operator = booleanOperator;
            this.priority = parseInt(properties.priority, 10) || 1;
            
            if (subConditionsIsArray) {
                this[booleanOperator] = subConditions.map(c => new Condition(c));
            } else {
                this[booleanOperator] = new Condition(subConditions);
            }
        } else if (!Object.prototype.hasOwnProperty.call(properties, 'condition')) {
            if (!Object.prototype.hasOwnProperty.call(properties, 'fact')) {
                throw new Error('Condition: constructor "fact" property required');
            }
            if (!Object.prototype.hasOwnProperty.call(properties, 'operator')) {
                throw new Error('Condition: constructor "operator" property required');
            }
            if (!Object.prototype.hasOwnProperty.call(properties, 'value')) {
                throw new Error('Condition: constructor "value" property required');
            }
            
            if (Object.prototype.hasOwnProperty.call(properties, 'priority')) {
                this.priority = parseInt(properties.priority, 10);
            }
        }
    }

    static booleanOperator(condition) {
        if (Object.prototype.hasOwnProperty.call(condition, 'any')) return 'any';
        if (Object.prototype.hasOwnProperty.call(condition, 'all')) return 'all';
        if (Object.prototype.hasOwnProperty.call(condition, 'not')) return 'not';
        return undefined;
    }

    booleanOperator() {
        return Condition.booleanOperator(this);
    }

    isBooleanOperator() {
        return Condition.booleanOperator(this) !== undefined;
    }

    isConditionReference() {
        return Object.prototype.hasOwnProperty.call(this, 'condition');
    }

    async evaluate(almanac, operatorMap) {
        if (!almanac) throw new Error('almanac required');
        if (!operatorMap) throw new Error('operatorMap required');
        if (this.isBooleanOperator()) throw new Error('Cannot evaluate() a boolean condition');

        const op = operatorMap.get(this.operator);
        if (!op) throw new Error(`Unknown operator: ${this.operator}`);

        const [rightHandSideValue, leftHandSideValue] = await Promise.all([
            almanac.getValue(this.value),
            almanac.factValue(this.fact, this.params, this.path)
        ]);

        const result = op.evaluate(leftHandSideValue, rightHandSideValue);
        
        return {
            result,
            leftHandSideValue,
            rightHandSideValue,
            operator: this.operator
        };
    }
}

class UndefinedFactError extends Error {
    constructor(...props) {
        super(...props);
        this.code = 'UNDEFINED_FACT';
    }
}

class Almanac {
    constructor(options = {}) {
        this.factMap = new Map();
        this.factResultsCache = new Map();
        this.allowUndefinedFacts = Boolean(options.allowUndefinedFacts);
        this.pathResolver = options.pathResolver || jsonPath;
        this.events = { success: [], failure: [] };
        this.ruleResults = [];
    }

    addEvent(event, outcome) {
        if (!outcome) throw new Error('outcome required: "success" | "failure"');
        this.events[outcome].push(event);
    }

    getEvents(outcome = '') {
        if (outcome) return this.events[outcome];
        return this.events.success.concat(this.events.failure);
    }

    addResult(ruleResult) {
        this.ruleResults.push(ruleResult);
    }

    getResults() {
        return this.ruleResults;
    }

    _getFact(factId) {
        return this.factMap.get(factId);
    }

    _addConstantFact(fact) {
        this.factMap.set(fact.id, fact);
        this._setFactValue(fact, {}, fact.value);
    }

    _setFactValue(fact, params, value) {
        const cacheKey = fact.getCacheKey(params);
        const factValue = Promise.resolve(value);
        if (cacheKey) {
            this.factResultsCache.set(cacheKey, factValue);
        }
        return factValue;
    }

    addFact(id, valueOrMethod, options) {
        let factId = id;
        let fact;
        if (id instanceof Fact) {
            factId = id.id;
            fact = id;
        } else {
            fact = new Fact(id, valueOrMethod, options);
        }
        
        this.factMap.set(factId, fact);
        if (fact.isConstant()) {
            this._setFactValue(fact, {}, fact.value);
        }
        return this;
    }

    async factValue(factId, params = {}, path = '') {
        let factValuePromise;
        const fact = this._getFact(factId);
        
        if (fact === undefined) {
            if (this.allowUndefinedFacts) {
                return Promise.resolve(undefined);
            } else {
                return Promise.reject(new UndefinedFactError(`Undefined fact: ${factId}`));
            }
        }
        
        if (fact.isConstant()) {
            factValuePromise = Promise.resolve(fact.calculate(params, this));
        } else {
            const cacheKey = fact.getCacheKey(params);
            const cacheVal = cacheKey && this.factResultsCache.get(cacheKey);
            if (cacheVal) {
                factValuePromise = Promise.resolve(cacheVal);
            } else {
                factValuePromise = this._setFactValue(fact, params, fact.calculate(params, this));
            }
        }
        
        const factValue = await factValuePromise;
        
        if (path) {
            if (factValue != null && typeof factValue === 'object') {
                return this.pathResolver(factValue, path);
            } else {
                return factValue;
            }
        }

        return factValue;
    }

    async getValue(value) {
        if (value != null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'fact')) {
            return this.factValue(value.fact, value.params, value.path);
        }
        return Promise.resolve(value);
    }
}

class RuleResult {
    constructor(conditions, event, priority, name) {
        this.conditions = deepClone(conditions);
        this.event = deepClone(event);
        this.priority = deepClone(priority);
        this.name = deepClone(name);
        this.result = null;
    }

    setResult(result) {
        this.result = result;
    }
}

class Rule extends EventEmitter {
    constructor(options) {
        super();
        if (typeof options === 'string') {
            options = JSON.parse(options);
        }
        
        if (options && options.conditions) {
            this.setConditions(options.conditions);
        }
        if (options && options.onSuccess) {
            this.on('success', options.onSuccess);
        }
        if (options && options.onFailure) {
            this.on('failure', options.onFailure);
        }
        if (options && (options.name || options.name === 0)) {
            this.setName(options.name);
        }

        const priority = (options && options.priority) || 1;
        this.setPriority(priority);

        const event = (options && options.event) || { type: 'unknown' };
        this.setEvent(event);
    }

    setPriority(priority) {
        priority = parseInt(priority, 10);
        if (priority <= 0) throw new Error('Priority must be greater than zero');
        this.priority = priority;
        return this;
    }

    setName(name) {
        if (!name && name !== 0) {
            throw new Error('Rule "name" must be defined');
        }
        this.name = name;
        return this;
    }

    setConditions(conditions) {
        if (!Object.prototype.hasOwnProperty.call(conditions, 'all') &&
            !Object.prototype.hasOwnProperty.call(conditions, 'any') &&
            !Object.prototype.hasOwnProperty.call(conditions, 'not') &&
            !Object.prototype.hasOwnProperty.call(conditions, 'condition')) {
            throw new Error('"conditions" root must contain a single instance of "all", "any", "not", or "condition"');
        }
        this.conditions = new Condition(conditions);
        return this;
    }

    setEvent(event) {
        if (!event) throw new Error('Rule: setEvent() requires event object');
        if (!Object.prototype.hasOwnProperty.call(event, 'type')) {
            throw new Error('Rule: setEvent() requires event object with "type" property');
        }
        this.ruleEvent = { type: event.type };
        this.event = this.ruleEvent;
        if (event.params) this.ruleEvent.params = event.params;
        return this;
    }

    setEngine(engine) {
        this.engine = engine;
        return this;
    }

    prioritizeConditions(conditions) {
        const factSets = conditions.reduce((sets, condition) => {
            let priority = condition.priority;
            if (!priority) {
                const fact = this.engine.getFact(condition.fact);
                priority = (fact && fact.priority) || 1;
            }
            if (!sets[priority]) sets[priority] = [];
            sets[priority].push(condition);
            return sets;
        }, {});
        
        return Object.keys(factSets)
            .sort((a, b) => Number(a) > Number(b) ? -1 : 1)
            .map(priority => factSets[priority]);
    }

    async evaluate(almanac) {
        const ruleResult = new RuleResult(this.conditions, this.ruleEvent, this.priority, this.name);

        const evaluateCondition = async (condition) => {
            // Ensure condition has the required methods
            if (!(condition instanceof Condition)) {
                condition = new Condition(condition);
            }
            
            if (condition.isConditionReference()) {
                return realize(condition);
            } else if (condition.isBooleanOperator()) {
                const subConditions = condition[condition.operator];
                let comparisonPromise;
                
                if (condition.operator === 'all') {
                    comparisonPromise = all(subConditions);
                } else if (condition.operator === 'any') {
                    comparisonPromise = any(subConditions);
                } else {
                    comparisonPromise = not(subConditions);
                }
                
                const comparisonValue = await comparisonPromise;
                const passes = comparisonValue === true;
                condition.result = passes;
                return passes;
            } else {
                const evaluationResult = await condition.evaluate(almanac, this.engine.operators);
                const passes = evaluationResult.result;
                condition.factResult = evaluationResult.leftHandSideValue;
                condition.valueResult = evaluationResult.rightHandSideValue;
                condition.result = passes;
                return passes;
            }
        };

        const evaluateConditions = async (conditions, method) => {
            if (!Array.isArray(conditions)) conditions = [conditions];
            const conditionResults = await Promise.all(conditions.map(condition => evaluateCondition(condition)));
            return method.call(conditionResults, result => result === true);
        };

        const prioritizeAndRun = async (conditions, operator) => {
            if (conditions.length === 0) return Promise.resolve(true);
            if (conditions.length === 1) return evaluateCondition(conditions[0]);
            
            const orderedSets = this.prioritizeConditions(conditions);
            let cursor = Promise.resolve(operator === 'all');
            
            for (const set of orderedSets) {
                cursor = cursor.then(async setResult => {
                    return operator === 'any'
                        ? (setResult || await evaluateConditions(set, Array.prototype.some))
                        : (setResult && await evaluateConditions(set, Array.prototype.every));
                });
            }
            return cursor;
        };

        const any = conditions => prioritizeAndRun(conditions, 'any');
        const all = conditions => prioritizeAndRun(conditions, 'all');
        const not = condition => prioritizeAndRun([condition], 'not').then(result => !result);

        const realize = conditionReference => {
            const condition = this.engine.conditions.get(conditionReference.condition);
            if (!condition) {
                if (this.engine.allowUndefinedConditions) {
                    conditionReference.result = false;
                    return Promise.resolve(false);
                } else {
                    throw new Error(`No condition ${conditionReference.condition} exists`);
                }
            } else {
                delete conditionReference.condition;
                Object.assign(conditionReference, deepClone(condition));
                return evaluateCondition(conditionReference);
            }
        };

        const processResult = async result => {
            ruleResult.setResult(result);
            const eventType = result ? 'success' : 'failure';
            await this.emitAsync(eventType, ruleResult.event, almanac, ruleResult);
            return ruleResult;
        };

        let result;
        if (ruleResult.conditions.any) {
            result = await any(ruleResult.conditions.any);
        } else if (ruleResult.conditions.all) {
            result = await all(ruleResult.conditions.all);
        } else if (ruleResult.conditions.not) {
            result = await not(ruleResult.conditions.not);
        } else {
            result = await realize(ruleResult.conditions);
        }

        return processResult(result);
    }
}

class Engine extends EventEmitter {
    constructor(rules = [], options = {}) {
        super();
        this.rules = [];
        this.allowUndefinedFacts = options.allowUndefinedFacts || false;
        this.allowUndefinedConditions = options.allowUndefinedConditions || false;
        this.replaceFactsInEventParams = options.replaceFactsInEventParams || false;
        this.pathResolver = options.pathResolver;
        this.operators = new OperatorMap();
        this.facts = new Map();
        this.conditions = new Map();
        this.status = 'READY';
        this.prioritizedRules = null;

        rules.forEach(r => this.addRule(r));
        this._addDefaultOperators();
        this._addDefaultDecorators();
    }

    _addDefaultOperators() {
        const operators = [
            new Operator('equal', (a, b) => a === b),
            new Operator('notEqual', (a, b) => a !== b),
            new Operator('in', (a, b) => b.indexOf(a) > -1),
            new Operator('notIn', (a, b) => b.indexOf(a) === -1),
            new Operator('contains', (a, b) => a.indexOf(b) > -1, Array.isArray),
            new Operator('doesNotContain', (a, b) => a.indexOf(b) === -1, Array.isArray)
        ];

        const numberValidator = factValue => Number.parseFloat(factValue).toString() !== 'NaN';
        operators.push(
            new Operator('lessThan', (a, b) => a < b, numberValidator),
            new Operator('lessThanInclusive', (a, b) => a <= b, numberValidator),
            new Operator('greaterThan', (a, b) => a > b, numberValidator),
            new Operator('greaterThanInclusive', (a, b) => a >= b, numberValidator)
        );

        operators.forEach(o => this.operators.addOperator(o));
    }

    _addDefaultDecorators() {
        const decorators = [
            new OperatorDecorator('someFact', (factValue, jsonValue, next) => 
                factValue.some(fv => next(fv, jsonValue)), Array.isArray),
            new OperatorDecorator('someValue', (factValue, jsonValue, next) => 
                jsonValue.some(jv => next(factValue, jv))),
            new OperatorDecorator('everyFact', (factValue, jsonValue, next) => 
                factValue.every(fv => next(fv, jsonValue)), Array.isArray),
            new OperatorDecorator('everyValue', (factValue, jsonValue, next) => 
                jsonValue.every(jv => next(factValue, jv))),
            new OperatorDecorator('swap', (factValue, jsonValue, next) => 
                next(jsonValue, factValue)),
            new OperatorDecorator('not', (factValue, jsonValue, next) => 
                !next(factValue, jsonValue))
        ];

        decorators.forEach(d => this.operators.addOperatorDecorator(d));
    }

    addRule(properties) {
        if (!properties) throw new Error('Engine: addRule() requires options');
        let rule;
        if (properties instanceof Rule) {
            rule = properties;
        } else {
            rule = new Rule(properties);
        }
        rule.setEngine(this);
        this.rules.push(rule);
        this.prioritizedRules = null;
        return this;
    }

    setCondition(name, conditions) {
        this.conditions.set(name, new Condition(conditions));
        return this;
    }

    addOperator(operatorOrName, cb) {
        this.operators.addOperator(operatorOrName, cb);
        return this;
    }

    addFact(id, valueOrMethod, options) {
        let factId = id;
        let fact;
        if (id instanceof Fact) {
            factId = id.id;
            fact = id;
        } else {
            fact = new Fact(id, valueOrMethod, options);
        }
        this.facts.set(factId, fact);
        return this;
    }

    getFact(factId) {
        return this.facts.get(factId);
    }

    prioritizeRules() {
        if (!this.prioritizedRules) {
            const ruleSets = this.rules.reduce((sets, rule) => {
                const priority = rule.priority;
                if (!sets[priority]) sets[priority] = [];
                sets[priority].push(rule);
                return sets;
            }, {});
            this.prioritizedRules = Object.keys(ruleSets).sort((a, b) => {
                return Number(a) > Number(b) ? -1 : 1;
            }).map(priority => ruleSets[priority]);
        }
        return this.prioritizedRules;
    }

    async evaluateRules(ruleArray, almanac) {
        return Promise.all(ruleArray.map(async rule => {
            if (this.status !== 'RUNNING') {
                return Promise.resolve();
            }
            const ruleResult = await rule.evaluate(almanac);
            almanac.addResult(ruleResult);
            
            if (ruleResult.result) {
                almanac.addEvent(ruleResult.event, 'success');
                await this.emitAsync('success', ruleResult.event, almanac, ruleResult);
            } else {
                almanac.addEvent(ruleResult.event, 'failure');
                await this.emitAsync('failure', ruleResult.event, almanac, ruleResult);
            }
        }));
    }

    async run(runtimeFacts = {}, runOptions = {}) {
        this.status = 'RUNNING';

        const almanac = runOptions.almanac || new Almanac({
            allowUndefinedFacts: this.allowUndefinedFacts,
            pathResolver: this.pathResolver
        });

        this.facts.forEach(fact => {
            almanac.addFact(fact);
        });

        for (const factId in runtimeFacts) {
            let fact;
            if (runtimeFacts[factId] instanceof Fact) {
                fact = runtimeFacts[factId];
            } else {
                fact = new Fact(factId, runtimeFacts[factId]);
            }
            almanac.addFact(fact);
        }

        const orderedSets = this.prioritizeRules();
        let cursor = Promise.resolve();

        return new Promise((resolve, reject) => {
            orderedSets.forEach(set => {
                cursor = cursor.then(() => {
                    return this.evaluateRules(set, almanac);
                }).catch(reject);
            });
            
            cursor.then(() => {
                this.status = 'FINISHED';
                const ruleResults = almanac.getResults();
                const { results, failureResults } = ruleResults.reduce((hash, ruleResult) => {
                    const group = ruleResult.result ? 'results' : 'failureResults';
                    hash[group].push(ruleResult);
                    return hash;
                }, { results: [], failureResults: [] });

                resolve({
                    almanac,
                    results,
                    failureResults,
                    events: almanac.getEvents('success'),
                    failureEvents: almanac.getEvents('failure')
                });
            }).catch(reject);
        });
    }
}

/**
 * Main Lambda handler function
 * Processes incoming requests through the rules engine
 * @param {Object} event - Lambda event object
 * @param {Object} context - Lambda context object
 * @param {Function} callback - Lambda callback function
 * @returns {Promise<Object>} Response object with destination
 */
exports.handler = async (event, context, callback) => {
    // Extract a request ID for tracing
    const requestId = context?.awsRequestId || `rules-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const logger = createLogger(requestId);
    
    const startTime = Date.now();
    let input = {};
    let rulesConfig = null;
    
    logger.info('=== Rules Engine Execution Started ===');
    logger.debug('Received event', { event });
    logger.debug('Received context', { context });
    
    try {
        // Parse input from various event structures
        logger.debug('Raw event received', { eventKeys: Object.keys(event) });
        
        if (event.rawRequest) {
            try {
                // If rawRequest is a string, parse it
                if (typeof event.rawRequest === 'string') {
                    input = JSON.parse(event.rawRequest);
                    logger.info('Parsed rawRequest as JSON string');
                } else {
                    // rawRequest is already an object
                    input = event.rawRequest;
                    logger.info('Using rawRequest as object');
                }
            } catch (parseErr) {
                logger.error('Failed to parse rawRequest JSON', {
                    error: parseErr.message,
                    rawRequest: event.rawRequest
                });
                const errorResponse = 'Voice_Default_Queue';
                return callback(null, errorResponse);
            }
        } else if (event.body) {
            // Standard Lambda/API Gateway structure
            input = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
            logger.info('Parsed body from event');
        } else if (event.requestBody) {
            // Alternative structure with requestBody
            input = typeof event.requestBody === 'string' ? JSON.parse(event.requestBody) : event.requestBody;
            logger.info('Parsed requestBody from event');
        } else if (event.input) {
            // Explicit input field
            input = typeof event.input === 'string' ? JSON.parse(event.input) : event.input;
            logger.info('Parsed input field from event');
        } else if (typeof event === 'string') {
            // Direct string input
            input = JSON.parse(event);
            logger.info('Parsed event as string');
        } else if (typeof event === 'object') {
            // Check if this looks like Data Action config (has requestType, requestTemplate, etc.)
            if (event.requestType && event.requestTemplate) {
                logger.error('Received Data Action configuration instead of processed request', {
                    hint: 'Check Data Action configuration - requestTemplate may not be processing correctly'
                });
                // Try to extract the actual data from requestTemplate if possible
                try {
                    const template = JSON.parse(event.requestTemplate);
                    if (template.rawRequest) {
                        input = template.rawRequest;
                        logger.info('Extracted input from requestTemplate');
                    } else {
                        throw new Error('Could not extract input from requestTemplate');
                    }
                } catch (e) {
                    logger.error('Failed to extract input from requestTemplate', { error: e.message });
                    const errorResponse = 'Voice_Default_Queue';
                    return callback(null, errorResponse);
                }
            } else {
                // Direct object input
                input = { ...event };
                logger.info('Using event object directly as input');
            }
        }
        
        logger.info('Rules Engine Input', { input });
        
        // Validate input - ensure we don't exceed maximum key-value pairs
        const inputKeys = Object.keys(input);
        if (inputKeys.length > MAX_INPUT_KEYS) {
            logger.error(`Input validation failed: too many keys`, {
                keyCount: inputKeys.length,
                maxAllowed: MAX_INPUT_KEYS
            });
            throw new Error(`Input contains ${inputKeys.length} key-value pairs. Maximum allowed is ${MAX_INPUT_KEYS}.`);
        }
        
        // Extract Genesys Cloud credentials & domain from headers or clientContext
        const usingHeaders = event.headers && event.headers.gcClientId && event.headers.gcClientSecret;
        const gcCredentials = {
            gcClientId: event.headers?.gcClientId || context.clientContext?.gcClientId,
            gcClientSecret: event.headers?.gcClientSecret || context.clientContext?.gcClientSecret
        };
        const domain = event.headers?.domain || context.clientContext?.domain;
        
        logger.info('Extracted credentials and domain', {
            source: usingHeaders ? 'headers' : 'clientContext',
            domain: domain
        });
        
        if (!domain) {
            logger.error('Missing domain in headers or client context');
            const errorResponse = 'Voice_Default_Queue';
            return callback(null, errorResponse);
        }
        
        if (!gcCredentials.gcClientId || !gcCredentials.gcClientSecret) {
            logger.error('Missing Genesys Cloud OAuth credentials');
            const errorResponse = 'Voice_Default_Queue';
            return callback(null, errorResponse);
        }
        
        // Get OAuth token
        const accessToken = await getGenesysCloudToken(domain, gcCredentials, logger);
        
        // Load rules configuration from data table
        rulesConfig = await loadRulesFromDataTable(domain, accessToken, logger);
        
        // Create and configure the rules engine
        const engine = new Engine([], rulesConfig.engineOptions);
        
        // Add custom operators from configuration
        if (rulesConfig.customOperators) {
            rulesConfig.customOperators.forEach(op => {
                engine.addOperator(op.name, op.evaluator);
                logger.debug(`Added custom operator: ${op.name}`);
            });
        }
        
        // Add dynamic facts that can access any input key
        engine.addFact('inputValue', (params, almanac) => {
            const key = params.key;
            return input[key] !== undefined ? input[key] : null;
        }, { cache: true });
        
        // Add a fact that provides all input keys
        engine.addFact('inputKeys', () => Object.keys(input), { cache: true });
        
        // Add a fact that provides the entire input object
        engine.addFact('fullInput', () => input, { cache: true });
        
        // Add additional dynamic facts from configuration
        if (rulesConfig.dynamicFacts) {
            rulesConfig.dynamicFacts.forEach(factConfig => {
                engine.addFact(factConfig.name, factConfig.calculator, factConfig.options);
                logger.debug(`Added dynamic fact: ${factConfig.name}`);
            });
        }
        
        // Add all rules from configuration
        rulesConfig.rules.forEach(rule => {
            engine.addRule(rule);
            logger.debug(`Added rule: ${rule.name} (priority: ${rule.priority})`);
        });
        
        // Set up event handlers for logging
        const matchedRules = [];
        
        if (rulesConfig.logging && rulesConfig.logging.enabled) {
            engine.on('success', (event, almanac, ruleResult) => {
                if (rulesConfig.logging.logMatchedRules) {
                    logger.info(`Rule matched`, {
                        ruleName: ruleResult.name,
                        priority: ruleResult.priority
                    });
                    matchedRules.push(ruleResult.name);
                }
            });

            engine.on('failure', (event, almanac, ruleResult) => {
                if (rulesConfig.logging.logUnmatchedRules) {
                    logger.debug(`Rule failed`, {
                        ruleName: ruleResult.name,
                        priority: ruleResult.priority
                    });
                }
            });
        }
        
        // Run the engine with the input data
        const result = await engine.run(input);
        
        // Get the first successful event (highest priority)
        const successfulEvent = result.events.length > 0 ? result.events[0] : null;
        const executionTime = Date.now() - startTime;
        
        if (rulesConfig.logging && rulesConfig.logging.logPerformanceMetrics) {
            logger.info('Execution metrics', {
                executionTimeMs: executionTime,
                rulesEvaluated: result.results.length + result.failureResults.length,
                rulesMatched: result.results.length,
                matchedRuleNames: matchedRules
            });
        }
        
        // Use event destination if available, otherwise use fallback
        let destination;
        if (successfulEvent?.params?.destination) {
            // A rule matched and has a destination
            destination = successfulEvent.params.destination;
            logger.info('Using matched rule destination', {
                destination: destination,
                reason: successfulEvent.params.reason
            });
        } else {
            // No rules matched - use fallback from lowest priority rule
            destination = getFallbackDestination(rulesConfig, logger);
            logger.info('No rules matched, using fallback destination', {
                destination: destination
            });
        }
        
        logger.info('Rules Engine Output', {
            destination: destination,
            totalExecutionTimeMs: Date.now() - startTime
        });
        
        // Return the destination string directly
        return callback(null, destination);
        
    } catch (error) {
        const executionTime = Date.now() - startTime;
        logger.error('Rules Engine Error', {
            errorMessage: error.message,
            stack: error.stack,
            executionTimeMs: executionTime
        });
        
        // If we have loaded rules, use fallback; otherwise use system default
        const fallbackDestination = rulesConfig 
            ? getFallbackDestination(rulesConfig, logger)
            : 'Voice_Default_Queue';
        
        logger.info('Returning fallback destination due to error', {
            destination: fallbackDestination
        });
        
        // On error, return the fallback destination
        return callback(null, fallbackDestination);
    }
};