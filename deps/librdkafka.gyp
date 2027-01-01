{
  "variables": {
    "CKJS_LINKING%": "<!(node ../util/get-env.js CKJS_LINKING static)",
    "librdkafka_config_header": "librdkafka/config.h",
    "conditions": [
      ['GENERATOR=="make"', {
        # GYP prefixes relative action inputs with $(srcdir). Use it for
        # the output too so both rules refer to the same Make target.
        "librdkafka_config_header": "$(srcdir)/deps/librdkafka/config.h",
      }],
    ],
  },
  'targets': [
    {
      "target_name": "librdkafka",
      "type": "none",
      "conditions": [
        [
          'OS=="win"',
          {
          },
          {
            "actions": [
              {
                "action_name": "configure",
                "inputs": [],
                "outputs": [
                  "<(librdkafka_config_header)",
                ],
                "action": [
                  "node", "../util/configure"
                ]
              },
              {
                "action_name": "build_dependencies",
                "inputs": [
                  "<(librdkafka_config_header)",
                ],
                "outputs": [
                  "deps/librdkafka/src/librdkafka.so",
                ],
                "action": [
                  "make", "-j", "-C", "librdkafka", "libs", "install-subdirs"
                ],
                "conditions": [
                  [
                    'CKJS_LINKING=="dynamic"',
                    {
                      "conditions": [
                        [
                          'OS=="mac"',
                          {
                            'outputs': [
                              'deps/librdkafka/src-cpp/librdkafka++.dylib',
                              'deps/librdkafka/src-cpp/librdkafka++.1.dylib',
                              'deps/librdkafka/src/librdkafka.dylib',
                              'deps/librdkafka/src/librdkafka.1.dylib',
                              'deps/librdkafka/src-cpp/librdkafka++.a',
                              'deps/librdkafka/src/librdkafka.a',
                            ]
                          },
                          {
                            'outputs': [
                              'deps/librdkafka/src-cpp/librdkafka++.so',
                              'deps/librdkafka/src-cpp/librdkafka++.so.1',
                              'deps/librdkafka/src/librdkafka.so',
                              'deps/librdkafka/src/librdkafka.so.1',
                              'deps/librdkafka/src-cpp/librdkafka++.a',
                              'deps/librdkafka/src/librdkafka.a',
                            ],
                          },
                        ],
                      ]
                    },
                    {
                      'outputs': [
                        'deps/librdkafka/src-cpp/librdkafka++.a',
                        'deps/librdkafka/src/librdkafka-static.a',
                      ],
                    }
                  ],
                ],
              }
            ]
          }

        ]
      ]
    }
  ]
}
