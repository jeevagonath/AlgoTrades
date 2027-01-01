"use strict";

const axios = require('axios');
var sha256 = require("crypto-js/sha256");
const fs = require('fs');
const path = require('path');

let { API } = require("./config");
const loginEndpoint = API.loginEndpoint || API.endpoint;
const tpEndpoint = API.tpEndpoint || (API.endpoint.replace(/\/NorenWClientAPI$/, '/NorenWClientTP'));
const WS = require("./WebSocket");

const logFile = path.join(process.cwd(), 'shoonya_api.log');

function logToDisk(message) {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}\n---\n`;
  fs.appendFileSync(logFile, logMessage);
}

function redactSensitiveValues(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveValues);
  if (!value || typeof value !== 'object') return value;

  const sensitiveField = /^(uid|jkey|pwd|password|factor2|totp|appkey|secret|secretkey|susertoken|access_token|authorization)$/i;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    sensitiveField.test(key) ? '[REDACTED]' : redactSensitiveValues(child)
  ]));
}

function redactRequestBody(data) {
  if (typeof data !== 'string') return '[omitted non-string request body]';

  try {
    const params = new URLSearchParams(data);
    for (const [key, value] of params.entries()) {
      if (key.toLowerCase() === 'jkey') {
        params.set(key, '[REDACTED]');
      } else if (key.toLowerCase() === 'jdata') {
        try {
          params.set(key, JSON.stringify(redactSensitiveValues(JSON.parse(value))));
        } catch {
          params.set(key, '[REDACTED; invalid JSON]');
        }
      }
    }

    if (params.has('jData') || params.has('jKey')) return params.toString();
  } catch {
    return '[omitted unrecognized request body]';
  }

  try {
    return JSON.stringify(redactSensitiveValues(JSON.parse(data)));
  } catch {
    return '[omitted unrecognized request body]';
  }
}

var NorenRestApi = function (params) {
  var self = this;
  self.__susertoken = "";

  var endpoint = API.endpoint
  var debug = API.debug
  var routes = {
    'authorize': '/QuickAuth',
    'gen_access_token': '/GenAcsTok',
    'logout': '/Logout',
    'forgot_password': '/ForgotPassword',
    'watchlist_names': '/MWList',
    'watchlist': '/MarketWatch',
    'watchlist_add': '/AddMultiScripsToMW',
    'watchlist_delete': '/DeleteMultiMWScrips',
    'placeorder': '/PlaceOrder',
    'modifyorder': '/ModifyOrder',
    'cancelorder': '/CancelOrder',
    'exitorder': '/ExitSNOOrder',
    'orderbook': '/OrderBook',
    'tradebook': '/TradeBook',
    'singleorderhistory': '/SingleOrdHist',
    'searchscrip': '/SearchScrip',
    'TPSeries': '/TPSeries',
    'optionchain': '/GetOptionChain',
    'option_greek': '/GetOptionGreek',
    'holdings': '/Holdings',
    'limits': '/Limits',
    'positions': '/PositionBook',
    'scripinfo': '/GetSecurityInfo',
    'getquotes': '/GetQuotes',
    'basket_margin': '/GetBasketMargin',
    'get_index_list': '/GetIndexList',
    'user_details': '/UserDetails',
    'client_details': '/ClientDetails',
  }

  axios.defaults.timeout = API.timeout || 10000;

  axios.interceptors.request.use(req => {
    const logMsg = `REQUEST: ${req.method} ${req.url}\nPayload: ${redactRequestBody(req.data)}`;
    try { logToDisk(logMsg); } catch (e) { }
    //console.log(`[Shoonya API] ${req.method} ${req.url}`);
    return req;
  }, error => {
    return Promise.reject(error);
  });

  // Add a response interceptor
  axios.interceptors.response.use(response => {
    const logMsg = `RESPONSE: ${response.config.url}\nStatus: ${response.status}\nData: ${JSON.stringify(redactSensitiveValues(response.data))}`;
    try { logToDisk(logMsg); } catch (e) { }

    if (response.status === 200) {
      return response.data;
    }
    return response.data;
  }, error => {
    const logMsg = `ERROR: ${error.config?.url}\nMessage: ${error.message}\nDetail: ${JSON.stringify(redactSensitiveValues(error.response?.data || {}))}`;
    try { logToDisk(logMsg); } catch (e) { }
    console.error(`[Shoonya API Error] ${error.message}`);

    if (error.response?.status === 401) {
      try {
        self.onSessionExpired?.();
      } catch (sessionError) {
        console.error('[Shoonya] Failed to invalidate expired session:', sessionError);
      }
    }

    if (error.response && error.response.data) {
      console.error('[Shoonya API Valid Error Data]', JSON.stringify(redactSensitiveValues(error.response.data), null, 2));
    }

    const apiError = new Error(error.response?.data?.emsg || error.message);
    apiError.status = error.response?.status || 500;
    apiError.data = error.response?.data;
    return Promise.reject(apiError);
  });


  function post_request(route, params, includeAuthHeader = false) {
    let url = loginEndpoint + routes[route];
    let payload = 'jData=' + JSON.stringify(params);
    if (self.__susertoken) {
      payload += '&jKey=' + self.__susertoken;
    }

    let headers = {
      'Content-Type': 'application/x-www-form-urlencoded'
    };
    const addAuthHeader = includeAuthHeader === true;
    if (addAuthHeader && self.__susertoken) {
      headers.Authorization = self.__susertoken;
    }

    //console.log(`[Shoonya] POST ${url} body: ${payload} authHeader=${addAuthHeader}`);
    return axios.post(url, payload, { headers });
  }

  // Uses the new login endpoint (NorenWClientAPI) — no session key appended
  function post_login_request(route, params) {
    let url = loginEndpoint + routes[route];
    let payload = 'jData=' + JSON.stringify(params);
    //console.log(`[Shoonya] LOGIN POST ${url} body: ${payload}`);
    return axios.post(url, payload, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
      });
  }

  function post_tp_request(route, params) {
    let url = tpEndpoint + routes[route];
    let payload = 'jData=' + JSON.stringify(params);
    //console.log(`[Shoonya] TP POST ${url} body: ${payload}`);
    return axios.post(url, payload, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    });
  }

  function normalizeShoonyaId(id) {
    if (typeof id !== 'string') return id;
    return id.replace(/_U$/, '');
  }

  self.setSessionDetails = function (response) {
    //console.log('[RestApi] setSessionDetails called with:', JSON.stringify(response, null, 2));
    self.__susertoken = response.susertoken || response.access_token;
    self.__username = normalizeShoonyaId(response.uid || response.USERID || response.actid || '');
    self.__accountid = normalizeShoonyaId(response.actid || response.uid || response.USERID || self.__username || '');
    //console.log(`[RestApi] Session Set: username=${self.__username}, accountid=${self.__accountid}`);
  };

  /**
   * Description
   * @method get_index_list
   * @param {string} exchange
   * @param {string} uid (optional)
   */
  self.get_index_list = function (exchange, uid) {
    let values = {};
    values["uid"] = uid || self.__username; // Use passed uid or fallback to stored username
    values["exch"] = exchange;

    let reply = post_request("get_index_list", values, self.__susertoken);
    return reply;
  };

  /**
    * Description
    * @method login
    * @param {string} userid
    * @param {string} password
    * @param {string} twoFA
    * @param {string} vendor_code
    * @param {string} api_secret
    * @param {string} imei
    */

  self.login = function (params) {

    let pwd = sha256(params.password).toString();
    let u_app_key = `${params.userid}|${params.api_secret}`
    let app_key = sha256(u_app_key).toString();

    let authparams = {
      "source": "API",
      "apkversion": "js:1.0.0",
      "uid": params.userid,
      "pwd": pwd,
      "factor2": params.twoFA,
      "vc": params.vendor_code,
      "appkey": app_key,
      "imei": params.imei
    };

    let auth_data = post_request("authorize", authparams);

    auth_data
      .then(response => {
        if (response.stat == 'Ok') {
          self.setSessionDetails(response);
        }
      }).catch(function (err) {
        throw err
      });

    return auth_data;
  };

  /**
   * New GenAcsTok OAuth exchange — replaces QuickAuth for the new Shoonya API.
   * @param {string} code     - Code received from Shoonya browser login redirect
   * @param {string} appKey   - Client Id from Shoonya API Key page
   * @param {string} secretKey - Secret Code from Shoonya API Key page
   */
  self.gen_access_token = function (code, appKey, secretKey) {
    // checksum = SHA256(appKey + secretKey + code)  — no separators
    let checksum = sha256(appKey + secretKey + code).toString();

    let params = {
      "code": code,
      "checksum": checksum
    };

    // Debug: log the appKey, code, and computed checksum so we can verify the verifier
    // Note: secretKey is intentionally not logged to avoid leaking sensitive data.
    try {
      //console.log(`[Shoonya] GenAcsTok: appKey=${appKey}, code=${code}, checksum=${checksum}`);
    } catch (e) { /* ignore logging errors */ }

    let token_data = post_login_request("gen_access_token", params);

    token_data
      .then(response => {
        if (response.stat === 'Ok') {
          // Map access_token into susertoken for compatibility with rest of app
          self.setSessionDetails({
            ...response,
            susertoken: response.access_token,
            uid: response.uid || response.USERID || appKey,
            actid: response.actid || response.uid || response.USERID || appKey
          });
        }
      }).catch(function (err) {
        console.error('[Shoonya] GenAcsTok error:', err);
      });

    return token_data;
  };

  self.quick_auth = function (params) {
    return post_login_request('authorize', params);
  };

  self.logout = function () {
    let values = {
      uid: self.__username || ''
    };
    let logout_request = post_request('logout', values);
    logout_request
      .then(response => {
        if (response.stat === 'Ok') {
          console.log('[Shoonya] Logout successful');
        }
      })
      .catch(err => {
        console.error('[Shoonya] Logout error:', err);
      });
    return logout_request;
  };


  /**
       * Description
       * @method searchscrip
       * @param {string} exchange
       * @param {string} searchtext
       */

  self.searchscrip = function (exchange, searchtext) {

    let values = {};
    values["uid"] = self.__username;
    values["exch"] = exchange;
    values["stext"] = searchtext;

    let reply = post_request("searchscrip", values, self.__susertoken);

    reply
      .then(response => {
        if (response.stat == 'Ok') {

        }
      }).catch(function (err) {
        throw err
      });

    return reply;
  };

  self.get_option_chain = function (exchange, tradingsymbol, strikeprice, count) {

    let values = {};
    values["uid"] = self.__username;
    values["exch"] = exchange;
    values["tsym"] = tradingsymbol;
    values["strprc"] = strikeprice.toString();
    values["cnt"] = count.toString();

    let reply = post_request("optionchain", values, self.__susertoken);

    return reply;
  };

  self.get_option_greek = function (params) {
    const values = {
      uid: self.__username,
      exch: params.exch,
      tsym: params.tsym,
      exd: params.exd,
      strprc: String(params.strprc),
      sptprc: String(params.sptprc),
      cnt: String(params.cnt),
      ltp: String(params.ltp),
      int_rate: String(params.int_rate),
      volatility: String(params.volatility),
      optt: params.optt
    };
    return post_request("option_greek", values, self.__susertoken);
  };

  /**
       * Description
       * @method get_quotes
       * @param {string} exchange
       * @param {string} token
       */

  self.get_quotes = function (exchange, token) {

    let values = {}
    values["uid"] = self.__username
    values["exch"] = exchange
    values["token"] = token
    //console.log(`[RestApi] get_quotes internal: uid=${self.__username}, exch=${exchange}, token=${token}`);

    if (!self.__username) {
      console.error('[RestApi] get_quotes aborted: uid (username) is missing');
      return Promise.reject({ stat: 'Not_Ok', emsg: 'Invalid Input : uid is Missing internally' });
    }

    let reply = post_request("getquotes", values, self.__susertoken);
    return reply;
  };

  self.get_security_info = function (exchange, token) {
    let values = {};
    values["uid"] = self.__username;
    values["exch"] = exchange;
    values["token"] = token;
    return post_request("scripinfo", values, self.__susertoken);
  };

  /**
       * Description
       * @method get_time_price_series
       * @param {string} exchange
       * @param {string} token
       * @param {string} starttime
       * @param {string} endtime
       * @param {string} interval
       */

  self.get_time_price_series = function (params) {

    let values = {}
    values["uid"] = self.__username;
    values["exch"] = params.exchange;
    values["token"] = params.token;
    values["st"] = params.starttime;
    if (params.endtime !== undefined)
      values["et"] = params.endtime;
    if (params.interval !== undefined)
      values["intrv"] = params.interval;

    let reply = post_request("TPSeries", values, self.__susertoken);
    return reply;
  };

  /**
       * Description
       * @method place_order
       * @param {string} buy_or_sell
       * @param {string} product_type
       */
  self.place_order = function (order) {

    let values = { 'ordersource': 'API' };
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;
    values["trantype"] = order.buy_or_sell;
    values["prd"] = order.product_type;
    values["exch"] = order.exchange;
    values["tsym"] = order.tradingsymbol;
    values["qty"] = order.quantity.toString();
    values["dscqty"] = order.discloseqty.toString();
    values["prctyp"] = order.price_type
    values["prc"] = order.price.toString();
    values["remarks"] = order.remarks;

    if (order.amo !== undefined)
      values["ret"] = order.retention;
    else
      values["ret"] = 'DAY';


    if (order.price_type === 'SL-LMT' && order.trigger_price !== undefined)
      values["trgprc"] = order.trigger_price.toString();

    if (order.amo !== undefined)
      values["amo"] = order.amo;

    //if cover order or high leverage order
    if (order.product_type == 'H') {
      values["blprc"] = order.bookloss_price.toString();
      //trailing price
      if (order.trail_price != 0.0) {
        values["trailprc"] = order.trail_price.toString();
      }
    }
    //bracket order
    if (order.product_type == 'B') {
      values["blprc"] = order.bookloss_price.toString();
      values["bpprc"] = order.bookprofit_price.toString();
      //trailing price
      if (order.trail_price != 0.0) {
        values["trailprc"] = order.trail_price.toString();
      }
    }

    let reply = post_request("placeorder", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method modify_order
       * @param {string} orderno
       * @param {string} exchange
       * @param {string} tradingsymbol
       * @param {integer} newquantity
       * @param {string} newprice_type
       * @param {integer} newprice
       * @param {integer} newtrigger_price
       * @param {integer} bookloss_price
       * @param {integer} bookprofit_price
       * @param {integer} trail_price
       */

  self.modify_order = function (modifyparams) {

    let values = { 'ordersource': 'API' };
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;
    values["norenordno"] = modifyparams.orderno;
    values["exch"] = modifyparams.exchange;
    values["tsym"] = modifyparams.tradingsymbol;
    values["qty"] = modifyparams.newquantity.toString();
    values["prctyp"] = modifyparams.newprice_type;
    values["prc"] = modifyparams.newprice.toString();

    if ((modifyparams.newprice_type == 'SL-LMT') || (modifyparams.newprice_type == 'SL-MKT')) {
      values["trgprc"] = modifyparams.newtrigger_price.toString();
    }

    //#if cover order or high leverage order
    if (modifyparams.bookloss_price !== undefined) {
      values["blprc"] = modifyparams.bookloss_price.toString();
    }
    //#trailing price
    if (modifyparams.trail_price !== undefined) {
      values["trailprc"] = modifyparams.trail_price.toString();
    }
    //#book profit of bracket order   
    if (modifyparams.bookprofit_price !== undefined) {
      values["bpprc"] = modifyparams.bookprofit_price.toString();
    }

    let reply = post_request("modifyorder", values, self.__susertoken);
    return reply;
  };

  /**
       * Description
       * @method cancel_order
       * @param {string} orderno     
       */

  self.cancel_order = function (orderno) {

    let values = { 'ordersource': 'API' };
    values["uid"] = self.__username;
    values["norenordno"] = orderno;

    let reply = post_request("cancelorder", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method exit_order
       * @param {string} orderno
       * @param {string} product_type
       */

  self.exit_order = function (orderno, product_type) {

    let values = {};
    values["uid"] = self.__username;
    values["norenordno"] = orderno;
    values["prd"] = product_type;

    let reply = post_request("exit_order", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method get_orderbook
       * @param no params
       */

  self.get_orderbook = function () {

    let values = {};
    values["uid"] = self.__username;

    let reply = post_request("orderbook", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method get_tradebook
       * @param no params
       */

  self.get_tradebook = function () {

    let values = {};
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;

    let reply = post_request("tradebook", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method get_holdings
       * @param product_type
       */

  self.get_holdings = function (product_type = 'C') {

    let values = {};
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;
    values["prd"] = product_type;

    let reply = post_request("holdings", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method get_positions
       * @param no params
       */

  self.get_positions = function () {

    let values = {};
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;

    let reply = post_request("positions", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method get_limits
       * @param optional params
       */

  self.get_limits = function (product_type = '', segment = '', exchange = '') {

    let values = {};
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;

    if (product_type != '') {
      values["prd"] = product_type
    }

    if (product_type != '') {
      values["seg"] = segment
    }

    if (exchange != '') {
      values["exch"] = exchange
    }

    let reply = post_request("limits", values, self.__susertoken);
    return reply;
  };

  /**
   * Description
   * @method basket_margin
   * @param params
   */
  self.basket_margin = function (params) {
    let values = Object.assign({}, params);
    values["uid"] = self.__username;
    values["actid"] = self.__accountid;

    let reply = post_request("basket_margin", values, self.__susertoken);
    return reply;
  };

  /**
   * Description
   * @method get_index_list
   * @param {string} exchange
   */
  self.get_index_list = function (exchange) {
    let values = {};
    values["uid"] = self.__username;
    values["actid"] = self.__accountid; // Included to match user request "apply the same uid" (and likely actid pattern)
    values["exch"] = exchange;

    let reply = post_request("get_index_list", values, self.__susertoken);
    return reply;
  };

  self.get_user_details = function (uid) {
    let values = {};
    values["uid"] = uid || self.__username;
    if (self.__accountid) values["actid"] = self.__accountid;

    let reply = post_request("user_details", values, self.__susertoken);
    return reply;
  };

  self.get_client_details = function (uid, actid) {
    let values = {};
    values["uid"] = uid || self.__username;
    values["actid"] = actid || self.__accountid;

    let reply = post_request("client_details", values, self.__susertoken);
    return reply;
  };
  /**
       * Description
       * @method start_websocket
       * @param no params
       */
  self.start_websocket = function (callbacks) {
    let web_socket = new WS({ 'url': API.websocket, 'apikey': self.__susertoken });

    self.web_socket = web_socket;
    let params = {
      'uid': self.__username,
      'actid': self.__username,
      'apikey': self.__susertoken,
    }

    return web_socket.connect(params, callbacks)
      .then(() => {
        //console.log('ws is connected');
      })
      .catch((err) => {
        console.error('WebSocket connection failed:', err);
        throw err;
      });
  };

  self.subscribe = function (instrument, feedtype) {
    let values = {};
    values['t'] = 't';
    values['k'] = Array.isArray(instrument) ? instrument.join('#') : instrument;
    self.web_socket.send(JSON.stringify(values));
  }

  self.stop_websocket = function () {
    try {
      if (self.web_socket) {
        self.web_socket.close();
        self.web_socket = null;
      }
    } catch (err) {
      console.error('[Shoonya] stop_websocket error:', err);
    }
  };


}


module.exports = NorenRestApi;
