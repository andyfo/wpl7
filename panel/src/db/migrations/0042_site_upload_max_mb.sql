-- The largest upload a site's PHP takes, in MB, when it has its own: what the panel writes into its
-- uploads.ini as upload_max_filesize, with post_max_size 1 MB more for the rest of the form. NULL
-- follows Settings -> Sites, as the container limits do. A post_max_size someone set in uploads.ini
-- by hand becomes the site's own the next time the panel writes the file.
ALTER TABLE `sites` ADD `upload_max_mb` integer;
