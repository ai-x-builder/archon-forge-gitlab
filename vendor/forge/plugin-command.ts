import { z } from 'zod';

/**
 * The name every plugin kind installs under, as a regex source without anchors. A plugin's
 * `archon-<kind>-<name>` executable is built from it.
 */
export const PLUGIN_NAME_PATTERN = '[a-z0-9]+(?:-[a-z0-9]+)*';
export const pluginNameSchema = z
  .string()
  .regex(new RegExp(`^${PLUGIN_NAME_PATTERN}$`), 'lowercase words joined by "-"');
