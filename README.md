# Genesys Rules Engine Cloud Function

## Version 3.0.0

## Overview

This Genesys Cloud Function implements a flexible rules-based routing engine that retrieves routing rules from a Genesys Cloud Data Table and processes them to determine call routing destinations. The function evaluates multiple conditions based on input parameters and returns the appropriate queue or destination for routing.

## Key Features

- **Data Table Integration**: Retrieves rules dynamically from Genesys Cloud Data Table
- **OAuth Authentication**: Secure authentication using Genesys Cloud OAuth2 client credentials
- **Flexible Rule Processing**: Supports complex conditional logic with multiple operators
- **Dynamic Facts**: Runtime-computed facts for advanced decision making
- **Custom Operators**: Extensible operator system for custom matching logic
- **Caching**: Intelligent caching of authentication tokens and rules for performance
- **Comprehensive Logging**: Structured JSON logging for debugging and monitoring
- **Fallback Mechanism**: Rule-specific fallback destinations ensure routing never fails

## Data Table Configuration

### Required Data Table Structure
- **Table ID**: `8d693c19-edea-410d-b3a7-5afd6f45b3c2`
- **Columns**:
  - `key` (string): Unique identifier for the rule configuration
  - `version` (number): Version number of the rule configuration
  - `description` (string): Description of the rule set
  - `rules` (string/JSON): JSON string containing the rules configuration
  - `isActive` (boolean): Flag indicating if this rule set is active

### API Call Sequence
The function uses a two-step process to retrieve rules:
1. **List rows**: `GET /api/v2/flows/datatables/{tableId}/rows` - Returns row keys only
2. **Get row data**: `GET /api/v2/flows/datatables/{tableId}/rows/{rowKey}?showbrief=false` - Returns full row data including `isActive` and `rules`

The function fetches all rows in parallel for performance, then finds the one with `isActive: true`.

### Rules JSON Structure

The `rules` column should contain a JSON string with the following structure:

```json
{
  "engineOptions": {
    "allowUndefinedFacts": true,
    "allowUndefinedConditions": false,
    "replaceFactsInEventParams": false
  },
  "logging": {
    "enabled": true,
    "logMatchedRules": true,
    "logUnmatchedRules": false,
    "logPerformanceMetrics": true
  },
  "rules": [
    {
      "name": "vipCustomerRule",
      "description": "Route VIP customers to priority support",
      "priority": 100,
      "defaultDestination": "Voice_VIP_Standard_Queue",
      "conditions": {
        "all": [
          {
            "fact": "inputValue",
            "params": { "key": "customerType" },
            "operator": "equal",
            "value": "vip"
          }
        ]
      },
      "event": {
        "type": "route_determined",
        "params": {
          "destination": "Voice_VIP_Priority_Queue",
          "priority": "high",
          "reason": "VIP customer identified"
        }
      }
    }
  ],
  "dynamicFacts": [...],
  "customOperators": [...]
}
```

## Data Action Configuration

### Output Contract
```json
{
  "$schema": "http://json-schema.org/draft-04/schema#",
  "type": "object",
  "properties": {
    "destination": {
      "type": "string",
      "description": "The destination queue name"
    }
  },
  "required": ["destination"]
}
```

### Success Template
```json
{
  "translationMap": {},
  "translationMapDefaults": {},
  "successTemplate": "{\n  \"destination\": \"${destination}\"\n}"
}
```

The function requires Genesys Cloud OAuth2 credentials, which can be provided through:

### Option 1: Headers (Preferred for testing)
```json
{
  "headers": {
    "gcClientId": "your-client-id",
    "gcClientSecret": "your-client-secret",
    "domain": "mypurecloud.com"
  }
}
```

### Option 2: Client Context (Production)
Configure these in your Genesys Cloud Integration:
- `gcClientId`: OAuth Client ID
- `gcClientSecret`: OAuth Client Secret  
- `domain`: Genesys Cloud domain

## Input Format

The function accepts input in multiple formats:

### Standard Format (rawRequest)
```json
{
  "rawRequest": "{\"customerType\":\"vip\",\"accountValue\":15000}"
}
```

### Direct Object Format
```json
{
  "customerType": "vip",
  "accountValue": 15000
}
```

### Body Format
```json
{
  "body": {
    "customerType": "vip",
    "accountValue": 15000
  }
}
```

**Note**: Maximum of 10 key-value pairs allowed in input.

## Output Format

The function returns a JSON object containing the destination queue name:

```json
{
  "destination": "Voice_VIP_Priority_Queue"
}
```

On error, it returns a fallback destination to ensure routing continues:

```json
{
  "destination": "Voice_Default_Queue"
}
```

## Rule Processing Logic

### Rule Evaluation
1. Rules are evaluated in priority order (highest priority first)
2. The first matching rule's destination is returned
3. If no rules match, the fallback destination is used

### Priority System
- Higher priority numbers are evaluated first
- Priority must be greater than 0
- Rules with the same priority are evaluated in parallel

### Fallback Mechanism
Each rule can specify its own `defaultDestination`. The fallback logic:
1. If a rule matches, use its destination
2. If no rules match, use the `defaultDestination` from the lowest priority rule
3. If no `defaultDestination` is found, use system default: `Voice_Default_Queue`

## Built-in Operators

### Comparison Operators
- `equal`: Exact match
- `notEqual`: Not equal
- `lessThan`: Less than (numbers)
- `lessThanInclusive`: Less than or equal (numbers)
- `greaterThan`: Greater than (numbers)
- `greaterThanInclusive`: Greater than or equal (numbers)

### Array Operators
- `in`: Value exists in array
- `notIn`: Value doesn't exist in array
- `contains`: Array contains value
- `doesNotContain`: Array doesn't contain value

### Decorator Operators
- `someFact`: At least one fact value matches
- `someValue`: At least one JSON value matches
- `everyFact`: All fact values match
- `everyValue`: All JSON values match
- `swap`: Swap fact and JSON values
- `not`: Negate the result

## Dynamic Facts

Dynamic facts are computed at runtime and can access the almanac:

```javascript
{
  "name": "isBusinessHours",
  "description": "Check if current time is within business hours",
  "calculator": "function(params, almanac) { ... }",
  "options": { "cache": true, "priority": 100 }
}
```

### Built-in Dynamic Facts
- `inputValue`: Access input values by key
- `inputKeys`: Get all input keys
- `fullInput`: Access complete input object

## Custom Operators

Extend the engine with custom matching logic:

```javascript
{
  "name": "containsAny",
  "description": "Check if string contains any substring",
  "evaluator": "function(factValue, jsonValue) { ... }"
}
```

## Error Handling

The function implements comprehensive error handling:

1. **Input Validation**: Validates input structure and size
2. **Authentication Errors**: Falls back to default queue
3. **Data Table Errors**: Uses fallback destination
4. **Rule Processing Errors**: Ensures a destination is always returned

## Performance Optimisation

### Caching
- **OAuth Token**: Cached until 5 minutes before expiry
- **Rules Configuration**: Cached for 60 seconds (reduces API calls)
- **Fact Results**: Cached during rule evaluation

### API Calls
- Row data is fetched in parallel for all rows (not sequentially)
- Rules are cached to avoid repeated Data Table lookups
- OAuth tokens are reused until near expiry

### Logging Levels
- `INFO`: Key operations and results
- `WARN`: Non-critical issues
- `ERROR`: Critical failures
- `DEBUG`: Detailed debugging information

## Monitoring

All logs are output as structured JSON with:
- `timestamp`: ISO 8601 timestamp
- `requestId`: Unique request identifier
- `level`: Log level
- `message`: Log message
- Additional context fields

## File Structure

```
/index.js (main function code)
/package.json (project metadata)
/README.md (this documentation)
```

Note: No node_modules folder is required as this function uses only native Node.js modules.

## Development

### Local Testing

```bash
npm test
```

### Validation

```bash
npm run validate
```

### Dependencies
- Node.js: >=18.0.0 (uses native https module, no external dependencies)

## Deployment

1. Create OAuth Client in Genesys Cloud with appropriate permissions:
   - `architect:datatable:view` - Required to list and read data table rows
   - `architect:datatableRow:view` - Required to read individual row data
   - Any additional permissions your organization requires

2. Configure Data Table with rules configuration
   - Ensure at least one row has `isActive` set to `true`
   - The `rules` column must contain valid JSON

3. Deploy function to Genesys Cloud
   - Upload the `index.js` file
   - No dependencies required

4. Configure Integration with OAuth credentials
   - Set `GC_Client_Id` and `GC_Client_Secret` in the integration credentials

## Troubleshooting

### Common Issues

1. **"No active rules found"**
   - Ensure at least one row has `isActive: true` (boolean, not string)
   - Check that your OAuth client has `architect:datatableRow:view` permission
   - Verify the Data Table ID is correct
   - Note: The rows list API only returns keys; individual rows must be fetched to see `isActive`

2. **"Missing OAuth credentials"**
   - Check gcClientId and gcClientSecret are provided
   - Verify domain is specified correctly (e.g., `euw2.pure.cloud`)

3. **"Invalid JSON in rules column"**
   - Validate JSON syntax in the rules column
   - Ensure all functions are properly stringified
   - Check for escaped quotes if editing in Genesys UI

4. **Fallback destination always returned**
   - Check rule conditions match input values
   - Review logs for rule evaluation details
   - Verify fact names and operators are correct
   - Ensure input is being parsed correctly (not receiving Data Action config)

### Debug Mode

Enable detailed logging by setting in rules configuration:
```json
{
  "logging": {
    "enabled": true,
    "logMatchedRules": true,
    "logUnmatchedRules": true,
    "logPerformanceMetrics": true
  }
}
```

## Support

For issues or questions:
1. Check structured logs for error details
2. Verify Data Table configuration
3. Ensure OAuth client has required permissions
4. Review rule conditions and priorities

## License

MIT License - Agentik Ltd.
