<?php
defined('ABSPATH') || exit;

/**
 * The REST bridge (docs/internal/connect-protocol.md, rest and read): one request to the site's
 * own REST API, run in this process through rest_do_request(), as a user the panel names or as no
 * one. Nothing goes over the network, so no application password is needed, and the answer is what
 * WordPress's REST server would have printed. `read` is a GET with the database read-only.
 */
final class WPL7_Connect_Rest
{
    const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
    const MAX_ROUTE = 2000;
    const MAX_QUERY = 65536;
    /** The body the panel gets back; longer is cut, and says so. */
    const MAX_BODY = 1048576;
    /** The response headers that travel back, lower-case. */
    const HEADERS = ['content-type', 'x-wp-total', 'x-wp-totalpages', 'link', 'allow'];

    /** The `rest` action: { method, route, query?, body?, user? }. */
    public static function action($params)
    {
        $method = isset($params['method']) ? $params['method'] : null;
        if (!in_array($method, self::METHODS, true)) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'method']);
        }
        $route = isset($params['route']) ? $params['route'] : null;
        // Not this plugin's own routes: they answer the panel directly and end the request, which
        // would cut this one short.
        if (!is_string($route) || $route === '' || $route[0] !== '/' || strlen($route) > self::MAX_ROUTE
            || preg_match('/[\x00-\x1f\x7f?#]/', $route)
            || stripos(rtrim($route, '/') . '/', '/' . WPL7_Connect_Server::REST_NAMESPACE . '/') === 0) {
            throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'route']);
        }
        $query = [];
        if (array_key_exists('query', $params) && $params['query'] !== null) {
            if (!is_string($params['query']) || strlen($params['query']) > self::MAX_QUERY) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'query']);
            }
            wp_parse_str(ltrim($params['query'], '?'), $query);
        }
        $user = 0;
        if (array_key_exists('user', $params) && $params['user'] !== null) {
            $found = is_string($params['user']) || is_int($params['user']) ? self::find_user((string) $params['user']) : false;
            if (!$found) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'user']);
            }
            $user = (int) $found->ID;
        }

        $request = new WP_REST_Request($method, $route);
        $request->set_query_params($query);
        if (array_key_exists('body', $params)) {
            $request->set_header('Content-Type', 'application/json');
            $request->set_body((string) wp_json_encode($params['body']));
        }
        // Only now, inside a request the panel signed and after every check, does anyone sign in.
        wp_set_current_user($user);
        $server = rest_get_server();
        $response = rest_do_request($request);
        // As WP_REST_Server::serve_request() goes on from its dispatch.
        $response = rest_ensure_response($response);
        if (is_wp_error($response)) {
            $response = self::error_to_response($response);
        }
        $response = apply_filters('rest_post_dispatch', rest_ensure_response($response), $server, $request);
        $status = (int) $response->get_status();
        $embed = false;
        if (isset($query['_embed'])) {
            $embed = function_exists('rest_parse_embed_param') ? rest_parse_embed_param($query['_embed']) : true;
        }
        $data = $server->response_to_data($response, $embed);
        $data = apply_filters('rest_pre_echo_response', $data, $server, $request);
        $body = '';
        if ($status !== 204 && $data !== null) {
            $options = array_key_exists('_pretty', $query) ? JSON_PRETTY_PRINT : 0;
            $options = (int) apply_filters('rest_json_encode_options', $options, $request);
            $encoded = wp_json_encode($data, $options);
            $body = is_string($encoded) ? $encoded : (string) json_encode($data, $options | JSON_PARTIAL_OUTPUT_ON_ERROR);
        }
        $truncated = strlen($body) > self::MAX_BODY;
        return [
            'status' => $status,
            'headers' => self::headers($response->get_headers()),
            // wp_json_encode() escapes every character past ASCII, so the cut cannot split one;
            // a body a filter encoded otherwise is cut on a character all the same.
            'body' => $truncated ? WPL7_Connect_Plugin::cut_bytes($body, self::MAX_BODY) : WPL7_Connect_Plugin::utf8_display($body),
            'truncated' => $truncated,
        ];
    }

    /**
     * The `read` action: { route, query?, user }. A GET for the panel's read tool, which an AI app
     * may use without asking, so nothing in the database may change, and no route of a plugin's may
     * run:
     *
     * - The database takes no changes, and that is tried, not assumed. WordPress renders a page's
     *   blocks and shortcodes as it reads it, and those may write: an empty Navigation block
     *   publishes a menu. Only the request's log is written.
     * - WordPress notes an option it deletes as gone in its cache, also where the database kept it.
     *   In a cache that lasts (Redis) the site would go without it, so the options are read anew then.
     * - Only WordPress's own controllers answer, for the route and for what `_embed` adds to it: a
     *   post type can bring its plugin's controller into wp/v2. Any other handler is swapped for a
     *   refusal when WordPress looks the route up. Any later, and its callbacks that check what was
     *   asked would have run.
     *
     * What a page does outside the database as it is rendered, such as sending an email, still happens.
     *
     * The panel reads the sites it hosts the same way (READ_PHP in panel/src/services/wpRest.ts): a
     * fix to one is made in the other.
     */
    public static function read($params)
    {
        $own = dirname((new ReflectionClass('WP_REST_Server'))->getFileName()) . '/';
        $refuse = function ($request) use ($params) {
            if ($request->get_route() === $params['route']) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'plugin_route']);
            }
            // In place of what `_embed` adds.
            return new WP_Error('wpl7_plugin_route', 'A plugin answers this route, not WordPress.', ['status' => 400]);
        };
        $asked = null;
        $swap = function ($routes) use ($own, $refuse, &$asked) {
            // What a page asks for as it is rendered is part of the page.
            if ($asked !== null) {
                return $routes;
            }
            foreach ($routes as $route => $handlers) {
                if (isset($handlers['callback'])) {
                    $handlers = [$handlers];
                }
                foreach ($handlers as $key => $handler) {
                    if (!is_numeric($key)) {
                        // An option of the route.
                        continue;
                    }
                    $by = isset($handler['callback']) && is_array($handler['callback']) ? reset($handler['callback']) : null;
                    if (is_object($by) && strpos((string) (new ReflectionClass($by))->getFileName(), $own) === 0) {
                        continue;
                    }
                    $handlers[$key] = ['callback' => $refuse] + array_intersect_key($handler, ['methods' => 1]);
                }
                $routes[$route] = $handlers;
            }
            return $routes;
        };
        $before = function ($response, $handler, $request) use (&$asked) {
            if ($asked === null) {
                $asked = $request;
            }
            return $response;
        };
        $after = function ($response, $handler, $request) use (&$asked) {
            if ($request === $asked) {
                $asked = null;
            }
            return $response;
        };
        $forget = function () {
            wp_cache_delete('alloptions', 'options');
            wp_cache_delete('notoptions', 'options');
        };
        add_action('delete_option', function () use ($forget) {
            add_action('shutdown', $forget, PHP_INT_MAX);
        });
        // A page may put a change off until the request ends, which is after the log. WordPress's cron
        // could not take its lock then, so it is left to another request.
        add_action('shutdown', [__CLASS__, 'read_only'], PHP_INT_MIN);
        remove_action('shutdown', '_wp_cron');
        add_filter('rest_endpoints', $swap, PHP_INT_MAX);
        add_filter('rest_request_before_callbacks', $before, PHP_INT_MIN, 3);
        add_filter('rest_request_after_callbacks', $after, PHP_INT_MAX, 3);
        global $wpdb;
        $errors = $wpdb->suppress_errors(true);
        $retries = isset($wpdb->reconnect_retries) ? $wpdb->reconnect_retries : 5;
        try {
            if (!self::read_only()) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'database']);
            }
            // As login and update do: the account the panel chose may be no administrator any more.
            $user = isset($params['user']) ? $params['user'] : null;
            $user = is_string($user) || is_int($user) ? self::find_user((string) $user) : false;
            if (!$user || !user_can($user, 'manage_options')) {
                throw new WPL7_Connect_Error(422, 'unsupported', ['detail' => 'user']);
            }
            return self::action(['method' => 'GET', 'user' => (int) $user->ID] + array_intersect_key($params, ['route' => 1, 'query' => 1]));
        } finally {
            remove_filter('rest_endpoints', $swap, PHP_INT_MAX);
            remove_filter('rest_request_before_callbacks', $before, PHP_INT_MIN);
            remove_filter('rest_request_after_callbacks', $after, PHP_INT_MAX);
            // For the request's log.
            $wpdb->reconnect_retries = $retries;
            $wpdb->query('SET SESSION TRANSACTION READ WRITE');
            $wpdb->suppress_errors($errors);
        }
    }

    /** Have the database refuse every change on this connection. Whether it does: one that would change nothing is tried. */
    public static function read_only()
    {
        global $wpdb;
        $wpdb->suppress_errors(true);
        $wpdb->reconnect_retries = 0; // A new connection would take changes again.
        if (function_exists('mysqli_report')) {
            // As WordPress does since 5.9: a refused query would throw, and end the page.
            mysqli_report(MYSQLI_REPORT_OFF);
        }
        $wpdb->query('SET SESSION TRANSACTION READ ONLY');
        return $wpdb->query("UPDATE $wpdb->options SET option_id = option_id WHERE 1 = 0") === false;
    }

    /** The headers that travel back, lower-case; the content type the REST server would send by default. */
    private static function headers($headers)
    {
        $out = ['content-type' => 'application/json; charset=' . get_option('blog_charset')];
        foreach ((array) $headers as $name => $value) {
            $name = strtolower((string) $name);
            if (in_array($name, self::HEADERS, true) && (is_string($value) || is_int($value))) {
                $out[$name] = WPL7_Connect_Plugin::cut((string) $value, 8192);
            }
        }
        return $out;
    }

    /** WP_REST_Server::error_to_response(), which is not public before WordPress 5.7's helper. */
    private static function error_to_response($error)
    {
        if (function_exists('rest_convert_error_to_response')) {
            return rest_convert_error_to_response($error);
        }
        $data = $error->get_error_data();
        $status = is_array($data) && isset($data['status']) ? (int) $data['status'] : 500;
        $errors = [];
        foreach ((array) $error->errors as $code => $messages) {
            foreach ((array) $messages as $message) {
                $errors[] = ['code' => $code, 'message' => $message, 'data' => $error->get_error_data($code)];
            }
        }
        $first = $errors ? $errors[0] : ['code' => 'rest_error', 'message' => '', 'data' => null];
        if (count($errors) > 1) {
            array_shift($errors);
            $first['additional_errors'] = $errors;
        }
        return new WP_REST_Response($first, $status);
    }

    /**
     * A user by id, email or login, as WP-CLI's --user takes one: a number is an id, an email is
     * looked up as an email and then as a login, anything else as a login. False when none is.
     */
    public static function find_user($value)
    {
        $value = trim((string) $value);
        if ($value === '') {
            return false;
        }
        if (is_numeric($value)) {
            return get_user_by('id', (int) $value);
        }
        if (is_email($value)) {
            $user = get_user_by('email', $value);
            return $user ? $user : get_user_by('login', $value);
        }
        return get_user_by('login', $value);
    }
}
